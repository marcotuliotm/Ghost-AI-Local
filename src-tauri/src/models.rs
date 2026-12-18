//! Gemma 4 models: the catalog (same files as Ghost AI's built-in engine),
//! where downloaded GGUFs are found, and resumable downloads from
//! huggingface.co.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
pub struct CatalogModel {
    pub id: &'static str,
    pub label: &'static str,
    pub repo: &'static str,
    pub file: &'static str,
    pub size: u64,
    /// SHA-256 of `file` (Hugging Face's LFS oid): checked before the
    /// download is renamed into place
    pub sha256: &'static str,
    pub description: &'static str,
    /// Image support: the vision projector (mmproj) GGUF and its size. It is
    /// downloaded next to the model under `vision_file`.
    pub vision_path: &'static str,
    pub vision_file: &'static str,
    pub vision_size: u64,
    pub vision_sha256: &'static str,
}

pub const CATALOG: &[CatalogModel] = &[
    CatalogModel {
        id: "gemma-4-e2b",
        label: "Gemma 4 E2B",
        repo: "giladgd/gemma-4-E2B-it-GGUF",
        file: "gemma-4-E2B-it.Q4_K_M.gguf",
        size: 3_455_404_448,
        sha256: "c10fa97adc2a86c96efb3987922517257bb4a08aabe171247af6968d7d85e68f",
        description: "Fastest. Works on 8 GB of memory.",
        vision_path: "mmproj/gemma-4-E2B-it.mmproj.Q8_0.gguf",
        vision_file: "gemma-4-E2B-it.mmproj.Q8_0.gguf",
        vision_size: 557_368_256,
        vision_sha256: "062835987fa04c62cd1f2aa350b9a1b452da7ec1d7a75ded056e4eccfae68411",
    },
    CatalogModel {
        id: "gemma-4-e4b",
        label: "Gemma 4 E4B",
        repo: "giladgd/gemma-4-E4B-it-GGUF",
        file: "gemma-4-E4B-it.Q4_K_M.gguf",
        size: 5_390_341_568,
        sha256: "9d8d2a0cb80678afaaaf1ade462e508e7834ec2ecf9030248414e61373d90758",
        description: "Recommended. Needs 16 GB of memory.",
        vision_path: "mmproj/gemma-4-E4B-it.mmproj.Q8_0.gguf",
        vision_file: "gemma-4-E4B-it.mmproj.Q8_0.gguf",
        vision_size: 559_875_008,
        vision_sha256: "2d7c36fc3ee0c648e43e95c0a7f36e9e52289cc477ad8ce14cc5d2805c852323",
    },
    CatalogModel {
        id: "gemma-4-12b",
        label: "Gemma 4 12B",
        repo: "giladgd/gemma-4-12B-it-GGUF",
        file: "gemma-4-12B-it.Q4_K_M.gguf",
        size: 7_381_382_336,
        sha256: "3ee029a0437c2df358f4fd789e2063d9dea7155735d66bace416ae590052f212",
        description: "Best answers, slower. Needs 24 GB of memory.",
        vision_path: "mmproj/gemma-4-12B-it.mmproj.Q8_0.gguf",
        vision_file: "gemma-4-12B-it.mmproj.Q8_0.gguf",
        vision_size: 158_987_904,
        vision_sha256: "4ab941950a35b3159ab1984b72e9e01e2a25d591de5d7862b1cd7f28ce9be2d5",
    },
];

const PARTIAL: &str = ".download";

/// Model files come from huggingface.co, which redirects the bytes to its own
/// storage (cdn-lfs*.hf.co, cas-bridge.xethub.hf.co…). Only HTTPS to these
/// hosts is allowed, for the first request and for every redirect.
pub fn is_download_host(url: &url::Url) -> bool {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    if url.port().is_some_and(|p| p != 443) {
        return false;
    }
    let Some(url::Host::Domain(host)) = url.host() else { return false };
    let host = host.to_ascii_lowercase();
    host == "huggingface.co" || host.ends_with(".huggingface.co") || host == "hf.co" || host.ends_with(".hf.co")
}

fn download_client() -> Result<reqwest::blocking::Client, String> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if is_download_host(attempt.url()) {
            attempt.follow()
        } else {
            attempt.error("Downloads come only from huggingface.co")
        }
    });
    reqwest::blocking::Client::builder()
        .redirect(policy)
        .referer(false)
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .timeout(None)
        .build()
        .map_err(|e| e.to_string())
}

/// Folders searched for GGUFs: this app's own (downloads go there), then the
/// Electron app's built-in engine folder, so its models are reused as-is.
pub fn model_dirs(own: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![own.to_path_buf()];
    if let Some(config) = dirs::config_dir() {
        for name in ["ghost-ai", "Ghost AI"] {
            dirs.push(config.join(name).join("llm-models"));
        }
    }
    dirs
}

#[derive(Debug, Clone, Serialize)]
pub struct InstalledModel {
    pub file: String,
    pub size: u64,
    pub label: String,
    pub folder: String,
}

pub fn installed(dirs: &[PathBuf]) -> Vec<InstalledModel> {
    let mut out: Vec<InstalledModel> = Vec::new();
    for dir in dirs {
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.flatten() {
            let file = entry.file_name().to_string_lossy().to_string();
            if !file.to_lowercase().ends_with(".gguf") || is_vision_file(&file) || out.iter().any(|m| m.file == file) {
                continue;
            }
            // fs::metadata follows symlinks (a model linked into the folder)
            let size = fs::metadata(entry.path()).map(|m| m.len()).unwrap_or(0);
            if size == 0 {
                continue;
            }
            let label = CATALOG
                .iter()
                .find(|c| c.file == file)
                .map(|c| c.label.to_string())
                .unwrap_or_else(|| file.trim_end_matches(".gguf").to_string());
            out.push(InstalledModel { file, size, label, folder: dir.to_string_lossy().to_string() });
        }
    }
    out.sort_by(|a, b| a.file.cmp(&b.file));
    out
}

/// Vision projectors sit next to the models but aren't models themselves
pub fn is_vision_file(name: &str) -> bool {
    name.to_lowercase().contains("mmproj")
}

/// The vision projector for a model file, when it has been downloaded
pub fn vision_for(dirs: &[PathBuf], model_file: &str) -> Option<PathBuf> {
    let model = CATALOG.iter().find(|c| c.file == model_file)?;
    dirs.iter()
        .map(|d| d.join(model.vision_file))
        .find(|p| p.metadata().map(|m| m.len() == model.vision_size).unwrap_or(false))
}

pub fn is_safe_file_name(name: &str) -> bool {
    name.to_lowercase().ends_with(".gguf")
        && !name.starts_with('.')
        && !name.contains("..")
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// Path of a downloaded model, only inside the known folders
pub fn resolve(dirs: &[PathBuf], file: &str) -> Option<PathBuf> {
    if !is_safe_file_name(file) {
        return None;
    }
    dirs.iter().map(|d| d.join(file)).find(|p| p.is_file())
}

/// Download a catalog model and its vision projector into `dir`, resuming
/// partial files; parts already present (in any of `dirs`) are skipped.
/// `progress` gets (downloaded, total) over both files a few times per second.
pub fn download(
    model: &CatalogModel,
    dir: &Path,
    dirs: &[PathBuf],
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    let has_model = resolve(dirs, model.file).is_some();
    let has_vision = vision_for(dirs, model.file).is_some();
    let total = if has_model { 0 } else { model.size } + if has_vision { 0 } else { model.vision_size };
    let mut done = 0;
    let target = match resolve(dirs, model.file) {
        Some(path) => path,
        None => {
            let url = format!("https://huggingface.co/{}/resolve/main/{}", model.repo, model.file);
            let path = download_file(&url, model.file, model.size, model.sha256, dir, cancel, |d, _| progress(d, total))?;
            done = model.size;
            path
        }
    };
    if !has_vision {
        let url = format!("https://huggingface.co/{}/resolve/main/{}", model.repo, model.vision_path);
        download_file(&url, model.vision_file, model.vision_size, model.vision_sha256, dir, cancel, |d, _| progress(done + d, total))?;
    }
    Ok(target)
}

/// Download `url` into `dir/file`, resuming a partial `.download` file and
/// checking the exact size and SHA-256 before the rename, so a file that was
/// swapped or corrupted on the way (or upstream) is never loaded. Shared by the Gemma and Whisper
/// catalogs (huggingface.co only).
pub fn download_file(
    url: &str,
    file_name: &str,
    expected_size: u64,
    expected_sha256: &str,
    dir: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    if !url.starts_with("https://huggingface.co/") || !url::Url::parse(url).is_ok_and(|u| is_download_host(&u)) {
        return Err("Downloads come only from huggingface.co".into());
    }
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let target = dir.join(file_name);
    if target.metadata().map(|m| m.len() == expected_size).unwrap_or(false) {
        return Ok(target);
    }
    let partial = dir.join(format!("{file_name}{PARTIAL}"));
    let mut offset = partial.metadata().map(|m| m.len()).unwrap_or(0);
    if offset >= expected_size {
        offset = 0;
    }

    let client = download_client()?;
    let mut request = client.get(url);
    if offset > 0 {
        request = request.header("Range", format!("bytes={offset}-"));
    }
    let mut response = request.send().map_err(|e| format!("Download failed: {e}"))?;
    if !response.status().is_success() {
        return Err(format!("Download failed: HTTP {}", response.status().as_u16()));
    }
    // 206 = resumed; anything else starts over
    if response.status().as_u16() != 206 {
        offset = 0;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(offset > 0)
        .truncate(offset == 0)
        .open(&partial)
        .map_err(|e| e.to_string())?;

    let mut downloaded = offset;
    let mut buf = vec![0u8; 1 << 20];
    let mut last = Instant::now();
    progress(downloaded, expected_size);
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Download canceled".into());
        }
        let n = response.read(&mut buf).map_err(|e| format!("Download failed: {e}"))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        downloaded += n as u64;
        if last.elapsed() >= Duration::from_millis(250) {
            last = Instant::now();
            progress(downloaded, expected_size);
        }
    }
    file.flush().map_err(|e| e.to_string())?;
    drop(file);

    let size = partial.metadata().map(|m| m.len()).unwrap_or(0);
    if size != expected_size {
        let _ = fs::remove_file(&partial);
        return Err(format!("Download incomplete ({size} of {} bytes). Try again.", expected_size));
    }
    if !sha256_matches(&partial, expected_sha256, cancel)? {
        let _ = fs::remove_file(&partial);
        return Err("Downloaded file failed its integrity check (SHA-256) and was deleted. Try again.".into());
    }
    fs::rename(&partial, &target).map_err(|e| e.to_string())?;
    progress(expected_size, expected_size);
    Ok(target)
}

/// Whether the file's SHA-256 is `expected` (lowercase hex). Reads in 1 MB
/// blocks so multi-GB models don't sit in memory; honours `cancel`.
pub fn sha256_matches(path: &Path, expected: &str, cancel: &AtomicBool) -> Result<bool, String> {
    use sha2::{Digest, Sha256};
    if expected.len() != 64 || !expected.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Ok(false);
    }
    let mut file = fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("Download canceled".into());
        }
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
    Ok(hex.eq_ignore_ascii_case(expected))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_and_redirects_stay_on_hugging_face() {
        let ok = |s: &str| is_download_host(&url::Url::parse(s).unwrap());
        for good in [
            "https://huggingface.co/giladgd/gemma-4-E2B-it-GGUF/resolve/main/x.gguf",
            "https://cdn-lfs.huggingface.co/repos/x",
            "https://cdn-lfs-us-1.hf.co/repos/x",
            "https://cas-bridge.xethub.hf.co/xet-bridge-us/x",
        ] {
            assert!(ok(good), "{good}");
        }
        for bad in [
            "http://huggingface.co/x",
            "https://huggingface.co.evil.com/x",
            "https://evilhf.co/x",
            "https://example.com/x",
            "https://user:pw@huggingface.co/x",
            "https://huggingface.co:8443/x",
            "https://127.0.0.1/x",
        ] {
            assert!(!ok(bad), "{bad}");
        }
        let cancel = AtomicBool::new(false);
        let err = download_file("https://example.com/x.gguf", "x.gguf", 1, "", &std::env::temp_dir(), &cancel, |_, _| {}).unwrap_err();
        assert!(err.contains("huggingface.co"));
    }

    #[test]
    fn sha256_check_accepts_only_the_exact_file() {
        let path = std::env::temp_dir().join(format!("ghost-sha-{}", std::process::id()));
        fs::write(&path, b"abc").unwrap();
        let cancel = AtomicBool::new(false);
        let abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
        assert!(sha256_matches(&path, abc, &cancel).unwrap());
        assert!(sha256_matches(&path, &abc.to_uppercase(), &cancel).unwrap());
        assert!(!sha256_matches(&path, &abc.replace('b', "c"), &cancel).unwrap());
        assert!(!sha256_matches(&path, "", &cancel).unwrap());
        assert!(!sha256_matches(&path, "zz", &cancel).unwrap());
        cancel.store(true, Ordering::Relaxed);
        assert!(sha256_matches(&path, abc, &cancel).is_err());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn every_catalog_file_has_a_pinned_sha256() {
        let ok = |h: &str| h.len() == 64 && h.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
        for m in CATALOG {
            assert!(ok(m.sha256) && ok(m.vision_sha256), "{}", m.id);
        }
        for m in crate::whisper::WHISPER_CATALOG {
            assert!(ok(m.sha256), "{}", m.id);
        }
        assert!(ok(crate::speaker::SHA256));
    }

    #[test]
    fn file_names_cannot_leave_the_folders() {
        assert!(is_safe_file_name("gemma-4-E2B-it.Q4_K_M.gguf"));
        assert!(!is_safe_file_name("../secret.gguf"));
        assert!(!is_safe_file_name("a/b.gguf"));
        assert!(!is_safe_file_name(".hidden.gguf"));
        assert!(!is_safe_file_name("model.bin"));
    }

    #[test]
    fn lists_ggufs_once_across_folders() {
        let base = std::env::temp_dir().join(format!("ghost-ai-test-{}", std::process::id()));
        let (a, b) = (base.join("a"), base.join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::write(a.join("gemma-4-E2B-it.Q4_K_M.gguf"), "x").unwrap();
        fs::write(b.join("gemma-4-E2B-it.Q4_K_M.gguf"), "xx").unwrap();
        fs::write(b.join("other.gguf.download"), "x").unwrap();
        fs::write(b.join("gemma-4-E2B-it.mmproj.Q8_0.gguf"), "x").unwrap();
        let list = installed(&[a.clone(), b.clone()]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].label, "Gemma 4 E2B");
        assert_eq!(list[0].size, 1);
        assert_eq!(resolve(&[a.clone(), b.clone()], "gemma-4-E2B-it.Q4_K_M.gguf"), Some(a.join("gemma-4-E2B-it.Q4_K_M.gguf")));
        assert_eq!(resolve(&[a.clone(), b.clone()], "missing.gguf"), None);
        // A projector of the wrong size doesn't count as downloaded
        assert_eq!(vision_for(&[a, b], "gemma-4-E2B-it.Q4_K_M.gguf"), None);
        fs::remove_dir_all(base).unwrap();
    }
}
