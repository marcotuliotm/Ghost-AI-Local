//! Documents for retrieval: reading the files the user picks (text of PDFs,
//! .txt / .md as UTF-8) and reading and writing the (encrypted) index file. Chunking, the index and
//! keyword search are in `documents.rs`.

use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::vault;

/// Same limit as the Electron version (MAX_DOCUMENT_BYTES)
pub const MAX_BYTES: u64 = 15 * 1024 * 1024;
pub const EXTENSIONS: &[&str] = &["pdf", "txt", "md", "markdown"];

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReadFile {
    pub name: String,
    pub ext: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn extension(name: &str) -> String {
    name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default()
}

/// Read one picked file: its text, or why it can't be used
pub fn read(path: &Path) -> ReadFile {
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let ext = extension(&name);
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let fail = |error: &str| ReadFile { name: name.clone(), ext: ext.clone(), size, text: None, error: Some(error.into()) };
    if !EXTENSIONS.contains(&ext.as_str()) {
        return fail("Unsupported file type (use .txt, .md or .pdf)");
    }
    if size > MAX_BYTES {
        return fail("File is larger than 15 MB");
    }
    let Ok(bytes) = fs::read(path) else { return fail("Could not read the file") };
    let text = if ext == "pdf" {
        // A malformed PDF must not take the app down
        match std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes)) {
            Ok(Ok(text)) => text,
            _ => return fail("Could not read this PDF"),
        }
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    ReadFile { name, ext, size, text: Some(text), error: None }
}

/// The saved index as read from disk
#[derive(Debug, PartialEq)]
pub enum Index {
    /// No index yet
    Missing,
    /// The index JSON (decrypted, or an older plain-text index)
    Text(String),
    /// An encrypted index that this key (or no key) can't open: it must not
    /// be overwritten, or the user's documents would be lost
    Locked,
}

/// Write the index atomically (a crash never leaves a half-written file),
/// readable by this user only (0600 in a 0700 folder). With a key the
/// documents' text is encrypted as the sessions are (`vault.rs`), so a copy
/// of the file (a backup, another app) doesn't expose the CV or notes.
pub fn save_index(dir: &Path, json_text: &str, key: Option<&[u8; 32]>) -> Result<(), String> {
    let body = match key {
        Some(key) => vault::seal(key, json_text)?,
        None => json_text.to_string(),
    };
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    vault::restrict(dir, 0o700);
    let tmp = dir.join("index.json.tmp");
    vault::write_private(&tmp, body.as_bytes())?;
    fs::rename(&tmp, dir.join("index.json")).map_err(|e| e.to_string())
}

pub fn load_index(dir: &Path, key: Option<&[u8; 32]>) -> Index {
    let Ok(body) = fs::read(dir.join("index.json")) else { return Index::Missing };
    if !vault::is_sealed(&body) {
        // Saved before encryption (rewritten encrypted on the next change)
        return Index::Text(String::from_utf8_lossy(&body).into_owned());
    }
    match key.and_then(|k| vault::open(k, &body)) {
        Some(text) => Index::Text(text),
        None => Index::Locked,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_text_files_and_refuses_others() {
        let dir = std::env::temp_dir().join(format!("ghost-docs-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("notes.md"), "# Title\nBrasília").unwrap();
        fs::write(dir.join("photo.png"), "x").unwrap();
        fs::write(dir.join("bad.pdf"), "not a pdf").unwrap();
        let md = read(&dir.join("notes.md"));
        assert_eq!(md.text.as_deref(), Some("# Title\nBrasília"));
        assert_eq!(md.ext, "md");
        assert!(read(&dir.join("photo.png")).error.unwrap().contains("Unsupported"));
        assert_eq!(read(&dir.join("bad.pdf")).error.as_deref(), Some("Could not read this PDF"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn index_is_encrypted_and_private() {
        let dir = std::env::temp_dir().join(format!("ghost-docs-index-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(load_index(&dir, Some(&[5; 32])), Index::Missing);
        let json = r#"{"version":2,"docs":[{"text":"Salário pretendido"}]}"#;
        save_index(&dir, json, Some(&[5; 32])).unwrap();
        let on_disk = fs::read_to_string(dir.join("index.json")).unwrap();
        assert!(!on_disk.contains("Salário"));
        assert_eq!(load_index(&dir, Some(&[5; 32])), Index::Text(json.into()));
        // Another key, or none, can't read it and must not overwrite it
        assert_eq!(load_index(&dir, Some(&[6; 32])), Index::Locked);
        assert_eq!(load_index(&dir, None), Index::Locked);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.join("index.json")).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn plain_index_still_loads_and_without_a_key_stays_private() {
        let dir = std::env::temp_dir().join(format!("ghost-docs-plain-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("index.json"), r#"{"version":1,"docs":[]}"#).unwrap();
        assert_eq!(load_index(&dir, Some(&[5; 32])), Index::Text(r#"{"version":1,"docs":[]}"#.into()));
        save_index(&dir, "{\"version\":2}", None).unwrap();
        assert_eq!(load_index(&dir, None), Index::Text("{\"version\":2}".into()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.join("index.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
