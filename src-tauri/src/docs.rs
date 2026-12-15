//! Documents for retrieval: reading the files the user picks (text of PDFs,
//! .txt / .md as UTF-8) and keeping the index file. Chunking, embeddings and
//! ranking stay in TypeScript (`src/platform/tauriDocuments.ts` with
//! `src/lib/rag.ts`), as in the Electron version.

use std::fs;
use std::path::Path;

use serde::Serialize;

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

/// Write the index atomically (a crash never leaves a half-written file)
pub fn save_index(dir: &Path, json_text: &str) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("index.json.tmp");
    fs::write(&tmp, json_text).map_err(|e| e.to_string())?;
    fs::rename(&tmp, dir.join("index.json")).map_err(|e| e.to_string())
}

pub fn load_index(dir: &Path) -> Option<String> {
    fs::read_to_string(dir.join("index.json")).ok()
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
        save_index(&dir, "{\"version\":1}").unwrap();
        assert_eq!(load_index(&dir).as_deref(), Some("{\"version\":1}"));
        fs::remove_dir_all(dir).unwrap();
    }
}
