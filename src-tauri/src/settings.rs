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

/// Where a settings file that can't be used is moved, so it isn't overwritten
pub const DAMAGED_NAME: &str = "settings.damaged.json";

#[derive(Debug, Default, PartialEq)]
pub struct Loaded {
    /// The stored settings; `None` means the defaults apply
    pub settings: Option<Value>,
    /// This app's own settings couldn't be used, so the defaults replace them
    /// (the UI says so)
    pub damaged: bool,
}

enum Read {
    Missing,
    Good(Value),
    /// Unreadable, over the size cap, or not a JSON object
    Bad,
}

fn read(path: &Path) -> Read {
    let meta = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Read::Missing,
        Err(_) => return Read::Bad,
    };
    if !meta.is_file() || meta.len() > MAX_SETTINGS_BYTES as u64 {
        return Read::Bad;
    }
    let settings = fs::read(path).ok().and_then(|body| serde_json::from_slice::<Value>(&body).ok());
    settings.filter(Value::is_object).map_or(Read::Bad, Read::Good)
}

/// The settings in `<data_dir>/settings.json`, or, on the very first run only,
/// the first usable file among `older` (the Electron app's).
///
/// A damaged settings file never falls back to `older`: those are choices from
/// long ago, and they could turn "Save sessions" on or "Hide from screen
/// sharing" off behind the user's back. The defaults (nothing saved, hidden)
/// apply instead, and the damaged file is kept as `DAMAGED_NAME`, because the
/// UI saves the settings in use right after loading them.
pub fn load(data_dir: &Path, older: &[PathBuf]) -> Loaded {
    let own = data_dir.join(FILE_NAME);
    let kept = data_dir.join(DAMAGED_NAME);
    match read(&own) {
        Read::Good(settings) => {
            // Possibly written 0644 by an older version
            vault::restrict(&own, 0o600);
            Loaded { settings: Some(settings), damaged: false }
        }
        Read::Bad => {
            match fs::rename(&own, &kept) {
                Ok(()) if kept.is_file() => vault::restrict(&kept, 0o600),
                Ok(()) => {}
                Err(e) => eprintln!("[settings] Could not keep the damaged settings file: {e}"),
            }
            Loaded { settings: None, damaged: true }
        }
        // Moved away by an earlier start that quit before saving: still not a first run
        Read::Missing if fs::symlink_metadata(&kept).is_ok() => Loaded { settings: None, damaged: true },
        Read::Missing => {
            let settings = older.iter().find_map(|path| match read(path) {
                Read::Good(settings) => Some(settings),
                _ => None,
            });
            Loaded { settings, damaged: false }
        }
    }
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
        assert_eq!(load(&dir, &[]), Loaded { settings: Some(settings), damaged: false });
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
        assert_eq!(load(&dir, &[electron.clone()]).settings, Some(json!({ "a": 1 })));
        assert_eq!(mode(&own), 0o600);
        // Another app's file is only read, never changed
        fs::remove_file(&own).unwrap();
        assert_eq!(load(&dir, &[electron.clone()]).settings, Some(json!({ "b": 2 })));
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
    fn first_run_takes_the_first_usable_older_file() {
        let dir = temp_dir("fallback");
        fs::create_dir_all(&dir).unwrap();
        let broken = dir.join("broken.json");
        let array = dir.join("array.json");
        let good = dir.join("good.json");
        fs::write(&broken, "{not json").unwrap();
        fs::write(&array, "[1]").unwrap();
        fs::write(&good, r#"{"ok":true}"#).unwrap();
        let older = [dir.join("none.json"), broken.clone(), array, dir.clone(), good];
        assert_eq!(load(&dir, &older), Loaded { settings: Some(json!({ "ok": true })), damaged: false });
        assert!(broken.exists()); // another app's file is never moved
        assert_eq!(load(&dir, &[]), Loaded::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn damaged_settings_never_bring_back_the_old_apps_choices() {
        let dir = temp_dir("damaged");
        fs::create_dir_all(&dir).unwrap();
        let electron = dir.join("electron.json");
        fs::write(&electron, r#"{"saveSessions":true,"hideFromScreenShare":false}"#).unwrap();
        let older = [electron];
        let defaults = Loaded { settings: None, damaged: true };

        let huge = format!(r#"{{"x":"{}"}}"#, "y".repeat(MAX_SETTINGS_BYTES));
        // Empty (a power cut), cut short, not UTF-8, not an object, too large
        let bodies: [&[u8]; 5] = [b"", br#"{"saveSessions":fal"#, b"{\"a\":\"\xff\"}", b"[1]", huge.as_bytes()];
        for body in bodies {
            fs::write(dir.join(FILE_NAME), body).unwrap();
            assert_eq!(load(&dir, &older), defaults);
            assert!(!dir.join(FILE_NAME).exists());
            assert_eq!(fs::read(dir.join(DAMAGED_NAME)).unwrap(), body); // kept as it was
            #[cfg(unix)]
            assert_eq!(mode(&dir.join(DAMAGED_NAME)), 0o600);
            // The app quit before saving: the next start isn't a first run either
            assert_eq!(load(&dir, &older), defaults);
        }

        // Once saved, the settings load as usual and the kept copy stays
        save(&dir, &json!({ "saveSessions": false })).unwrap();
        assert_eq!(load(&dir, &older), Loaded { settings: Some(json!({ "saveSessions": false })), damaged: false });
        assert!(dir.join(DAMAGED_NAME).exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
