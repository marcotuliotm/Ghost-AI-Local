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
    pub description: &'static str,
}

pub const CATALOG: &[CatalogModel] = &[
    CatalogModel {
        id: "gemma-4-e2b",
        label: "Gemma 4 E2B",
        repo: "giladgd/gemma-4-E2B-it-GGUF",
        file: "gemma-4-E2B-it.Q4_K_M.gguf",
        size: 3_455_404_448,
        description: "Fastest. Works on 8 GB of memory.",
    },
    CatalogModel {
        id: "gemma-4-e4b",
        label: "Gemma 4 E4B",
        repo: "giladgd/gemma-4-E4B-it-GGUF",
        file: "gemma-4-E4B-it.Q4_K_M.gguf",
        size: 5_390_341_568,
        description: "Recommended. Needs 16 GB of memory.",
    },
    CatalogModel {
        id: "gemma-4-12b",
        label: "Gemma 4 12B",
        repo: "giladgd/gemma-4-12B-it-GGUF",
        file: "gemma-4-12B-it.Q4_K_M.gguf",
        size: 7_381_382_336,
        description: "Best answers, slower. Needs 24 GB of memory.",
    },
];

const PARTIAL: &str = ".download";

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
            if !file.to_lowercase().ends_with(".gguf") || out.iter().any(|m| m.file == file) {
                continue;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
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

/// Download a catalog model into `dir`, resuming a partial file. `progress`
/// gets (downloaded, total) a few times per second.
pub fn download(
    model: &CatalogModel,
    dir: &Path,
    cancel: &AtomicBool,
    progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    let url = format!("https://huggingface.co/{}/resolve/main/{}", model.repo, model.file);
    download_file(&url, model.file, model.size, dir, cancel, progress)
}

/// Download `url` into `dir/file`, resuming a partial `.download` file and
/// checking the exact size before the rename. Shared by the Gemma and Whisper
/// catalogs (huggingface.co only).
pub fn download_file(
    url: &str,
    file_name: &str,
    expected_size: u64,
    dir: &Path,
    cancel: &AtomicBool,
    mut progress: impl FnMut(u64, u64),
) -> Result<PathBuf, String> {
    if !url.starts_with("https://huggingface.co/") {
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

    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .timeout(None)
        .build()
        .map_err(|e| e.to_string())?;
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
    fs::rename(&partial, &target).map_err(|e| e.to_string())?;
    progress(expected_size, expected_size);
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let base = std::env::temp_dir().join(format!("ghost-gemma-test-{}", std::process::id()));
        let (a, b) = (base.join("a"), base.join("b"));
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::write(a.join("gemma-4-E2B-it.Q4_K_M.gguf"), "x").unwrap();
        fs::write(b.join("gemma-4-E2B-it.Q4_K_M.gguf"), "xx").unwrap();
        fs::write(b.join("other.gguf.download"), "x").unwrap();
        let list = installed(&[a.clone(), b.clone()]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].label, "Gemma 4 E2B");
        assert_eq!(list[0].size, 1);
        assert_eq!(resolve(&[a.clone(), b.clone()], "gemma-4-E2B-it.Q4_K_M.gguf"), Some(a.join("gemma-4-E2B-it.Q4_K_M.gguf")));
        assert_eq!(resolve(&[a, b], "missing.gguf"), None);
        fs::remove_dir_all(base).unwrap();
    }
}
