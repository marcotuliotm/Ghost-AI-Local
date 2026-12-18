//! settings.json in the app's data folder: private to this user and bounded in size.
//!
//! Settings hold the user's own prompt presets (system prompts can carry personal
//! or company details), so the file is written mode 0600 inside a 0700 folder,
//! like the sessions and the documents index. A settings file left readable by
//! an older version is tightened the next time it is read or written.

use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

use crate::vault;

/// Far above any real settings (a few KB, even with many presets)
pub const MAX_SETTINGS_BYTES: usize = 1024 * 1024;

pub const FILE_NAME: &str = "settings.json";

/// The first readable settings object among `candidates` (own file first, then
/// the Electron app's, for the first run). A file over the size cap, or that
/// isn't a JSON object, is skipped.
pub fn load(candidates: &[PathBuf]) -> Option<Value> {
    for (i, path) in candidates.iter().enumerate() {
        let Ok(meta) = fs::metadata(path) else { continue };
        if !meta.is_file() || meta.len() > MAX_SETTINGS_BYTES as u64 {
            continue;
        }
        let Ok(text) = fs::read_to_string(path) else { continue };
        let Ok(settings) = serde_json::from_str::<Value>(&text) else { continue };
        if !settings.is_object() {
            continue;
        }
        if i == 0 {
            // Our own file, possibly written 0644 by an older version
            vault::restrict(path, 0o600);
        }
        return Some(settings);
    }
    None
}

/// Writes `settings` to `<data_dir>/settings.json` atomically, mode 0600 in a
/// 0700 folder. Refuses anything that isn't an object or is over the size cap.
pub fn save(data_dir: &Path, settings: &Value) -> Result<(), String> {
    if !settings.is_object() {
        return Err("Settings must be an object".into());
    }
    let body = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    if body.len() > MAX_SETTINGS_BYTES {
        return Err("Settings are too large".into());
    }
    fs::create_dir_all(data_dir).map_err(|e| e.to_string())?;
    vault::restrict(data_dir, 0o700);
    let path = data_dir.join(FILE_NAME);
    let tmp = data_dir.join(format!("{FILE_NAME}.tmp"));
    vault::write_private(&tmp, &body)?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ghost-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[cfg(unix)]
    fn mode(path: &Path) -> u32 {
        use std::os::unix::fs::PermissionsExt;
        fs::metadata(path).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = temp_dir("roundtrip");
        let settings = json!({ "opacity": 0.9, "presets": [{ "id": "p", "systemPrompt": "I work at Acme" }] });
        save(&dir, &settings).unwrap();
        assert_eq!(load(&[dir.join(FILE_NAME)]), Some(settings));
        assert!(!dir.join("settings.json.tmp").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn saved_file_and_folder_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("private");
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        // An older version left the file world-readable
        fs::write(dir.join(FILE_NAME), "{}").unwrap();
        fs::set_permissions(dir.join(FILE_NAME), fs::Permissions::from_mode(0o644)).unwrap();

        save(&dir, &json!({ "fontSize": 14 })).unwrap();
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(FILE_NAME)), 0o600);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn loading_own_file_tightens_old_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("tighten");
        fs::create_dir_all(&dir).unwrap();
        let own = dir.join(FILE_NAME);
        let electron = dir.join("electron.json");
        fs::write(&own, r#"{"a":1}"#).unwrap();
        fs::write(&electron, r#"{"b":2}"#).unwrap();
        for f in [&own, &electron] {
            fs::set_permissions(f, fs::Permissions::from_mode(0o644)).unwrap();
        }
        assert_eq!(load(&[own.clone(), electron.clone()]), Some(json!({ "a": 1 })));
        assert_eq!(mode(&own), 0o600);
        // Another app's file is only read, never changed
        assert_eq!(load(&[dir.join("missing.json"), electron.clone()]), Some(json!({ "b": 2 })));
        assert_eq!(mode(&electron), 0o644);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_non_objects_and_oversized_settings() {
        let dir = temp_dir("reject");
        assert!(save(&dir, &json!([1, 2])).is_err());
        assert!(save(&dir, &json!("x")).is_err());
        let huge = json!({ "presets": "x".repeat(MAX_SETTINGS_BYTES) });
        assert_eq!(save(&dir, &huge).unwrap_err(), "Settings are too large");
        assert!(!dir.join(FILE_NAME).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_skips_bad_files_and_falls_back() {
        let dir = temp_dir("fallback");
        fs::create_dir_all(&dir).unwrap();
        let broken = dir.join("broken.json");
        let array = dir.join("array.json");
        let huge = dir.join("huge.json");
        let good = dir.join("good.json");
        fs::write(&broken, "{not json").unwrap();
        fs::write(&array, "[1]").unwrap();
        fs::write(&huge, format!(r#"{{"x":"{}"}}"#, "y".repeat(MAX_SETTINGS_BYTES))).unwrap();
        fs::write(&good, r#"{"ok":true}"#).unwrap();
        assert_eq!(load(&[broken, array, huge, dir.clone(), good]), Some(json!({ "ok": true })));
        assert_eq!(load(&[dir.join("none.json")]), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
