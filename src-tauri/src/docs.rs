//! Documents for retrieval: reading the files the user picks (text of PDFs,
//! .txt / .md as UTF-8) and reading and writing the (encrypted) index file. Chunking, the index and
//! keyword search are in `documents.rs`.

use std::fs;
use std::path::Path;

use serde::Serialize;

use crate::{pdf, vault};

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
        // In a separate process: a hostile PDF must not take the app down
        match pdf::extract(&bytes) {
            Ok(text) => text,
            Err(e) => return fail(&e),
        }
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    ReadFile { name, ext, size, text: Some(text), error: None }
}

/// The saved index as read from disk
#[derive(Debug, PartialEq)]
pub enum Index {
    /// No index yet, or an empty file: there is nothing to lose
    Missing,
    /// The decrypted index JSON
    Text(String),
    /// The JSON of an index saved in plain text by an older version: to be
    /// rewritten encrypted as soon as there is a key
    Plain(String),
    /// An encrypted index that this key (or no key) can't open: it must not
    /// be overwritten, or the user's documents would be lost
    Locked,
    /// The file is there but reading it failed (permissions, disk error):
    /// must not be overwritten either
    Unreadable(String),
}

/// Write the index atomically (a crash never leaves a half-written file),
/// readable by this user only (0600 in a 0700 folder). The documents' text is
/// always encrypted, as the sessions are (`vault.rs`), so a copy of the file
/// (a backup, another app) doesn't expose the CV or notes. The key isn't
/// optional: there is no way to write this file in plain text.
pub fn save_index(dir: &Path, json_text: &str, key: &[u8; 32]) -> Result<(), String> {
    let body = vault::seal(key, json_text)?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    vault::restrict(dir, 0o700);
    let tmp = dir.join("index.json.tmp");
    vault::write_private(&tmp, body.as_bytes())?;
    fs::rename(&tmp, dir.join("index.json")).map_err(|e| e.to_string())
}

pub fn load_index(dir: &Path, key: Option<&[u8; 32]>) -> Index {
    let body = match fs::read(dir.join("index.json")) {
        Ok(body) => body,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Index::Missing,
        Err(e) => return Index::Unreadable(e.to_string()),
    };
    // Empty, or only the zeros a power cut can leave in place of the data
    if body.iter().all(|b| *b == 0 || b.is_ascii_whitespace()) {
        return Index::Missing;
    }
    if !vault::is_sealed(&body) {
        return Index::Plain(String::from_utf8_lossy(&body).into_owned());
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
        save_index(&dir, json, &[5; 32]).unwrap();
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
    fn only_a_missing_or_empty_index_counts_as_missing() {
        let dir = std::env::temp_dir().join(format!("ghost-docs-unreadable-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        // A folder in the file's place: reading fails for root too
        fs::create_dir_all(dir.join("index.json")).unwrap();
        assert!(matches!(load_index(&dir, Some(&[5; 32])), Index::Unreadable(_)));
        fs::remove_dir(dir.join("index.json")).unwrap();
        for empty in ["", " \n", "\0\0\0\0"] {
            fs::write(dir.join("index.json"), empty).unwrap();
            assert_eq!(load_index(&dir, Some(&[5; 32])), Index::Missing);
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn plain_index_still_loads() {
        let dir = std::env::temp_dir().join(format!("ghost-docs-plain-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("index.json"), r#"{"version":1,"docs":[]}"#).unwrap();
        assert_eq!(load_index(&dir, Some(&[5; 32])), Index::Plain(r#"{"version":1,"docs":[]}"#.into()));
        assert_eq!(load_index(&dir, None), Index::Plain(r#"{"version":1,"docs":[]}"#.into()));
        fs::remove_dir_all(dir).unwrap();
    }
}
