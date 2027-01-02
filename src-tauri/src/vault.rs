//! Encrypted session files (Settings > Privacy > "Save session history").
//! One file per session in `<data>/sessions/<uuid>.json`, readable by this
//! user only, holding `{ version: 2, encrypted: base64(nonce || AES-256-GCM) }`.
//! The 256-bit key is created on first use and kept in the macOS Keychain
//! (item "Ghost AI Sessions"), so the files can't be read by copying them.
//! Without a key store nothing is saved (as in the Electron version).
//!
//! The session logic (sanitizing, search, deleted ids) is in `sessions.rs`.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use base64::Engine as _;
use serde_json::{json, Value};

const FILE_VERSION: u64 = 2;
const NONCE_LEN: usize = 12;

#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "Ghost AI Sessions";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "ghost-ai";

pub struct Vault {
    dir: PathBuf,
    key: Option<[u8; 32]>,
}

/// Session ids are UUIDs, so they can't name other paths
pub fn is_valid_id(id: &str) -> bool {
    let parts: Vec<&str> = id.split('-').collect();
    parts.len() == 5
        && parts.iter().zip([8, 4, 4, 4, 12]).all(|(p, n)| p.len() == n && p.chars().all(|c| c.is_ascii_hexdigit()))
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

/// Stands in for the key store when testing on other systems (debug builds only)
const TEST_KEY_VAR: &str = "GHOST_TEST_SESSION_KEY";

/// The key named by `GHOST_TEST_SESSION_KEY` (base64, 32 bytes): `None` when
/// it doesn't apply, `Some(None)` when it is set but isn't a valid key. A
/// release build always ignores it, so nobody who can set the app's
/// environment (e.g. `launchctl setenv`) can swap the Keychain key for one
/// they know and read every session saved from then on.
fn test_key(debug_build: bool, value: Option<std::ffi::OsString>) -> Option<Option<[u8; 32]>> {
    if !debug_build {
        return None;
    }
    let value = value?;
    Some(b64().decode(value.to_string_lossy().trim().as_bytes()).ok().and_then(|k| k.try_into().ok()))
}

/// The key from the system key store, created there on first use. `None`
/// when there is no key store (then nothing is saved). In debug builds on
/// other systems, `GHOST_TEST_SESSION_KEY` stands in for it (`test_key`).
///
/// One caller at a time: sessions and documents may both ask first, and if
/// each created a key, what was encrypted with the replaced one would be lost.
pub fn system_key() -> Option<[u8; 32]> {
    static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
    let _guard = ONE_AT_A_TIME.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(key) = test_key(cfg!(debug_assertions), std::env::var_os(TEST_KEY_VAR)) {
        return key;
    }
    #[cfg(target_os = "macos")]
    {
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT).ok()?;
        match entry.get_password() {
            Ok(stored) => b64().decode(stored.trim()).ok()?.try_into().ok(),
            Err(keyring::Error::NoEntry) => {
                let key: [u8; 32] = Aes256Gcm::generate_key(OsRng).into();
                entry.set_password(&b64().encode(key)).ok()?;
                Some(key)
            }
            Err(_) => None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    None
}

impl Vault {
    pub fn new(dir: PathBuf, key: Option<[u8; 32]>) -> Self {
        Self { dir, key }
    }

    pub fn encrypted(&self) -> bool {
        self.key.is_some()
    }

    fn cipher(&self) -> Result<Aes256Gcm, String> {
        let key = self.key.ok_or("Encryption is not available on this system, so sessions are not saved.")?;
        Ok(Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&key)))
    }

    fn file(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Every session that can be decrypted, as the JSON text it was saved with
    pub fn load_all(&self) -> Vec<String> {
        let Ok(cipher) = self.cipher() else { return Vec::new() };
        let Ok(entries) = fs::read_dir(&self.dir) else { return Vec::new() };
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let Some(id) = name.strip_suffix(".json") else { continue };
            if !is_valid_id(id) {
                continue;
            }
            // Unreadable files (corrupt, or a key that is gone) are skipped, not deleted
            if let Some(text) = read_file(&entry.path(), &cipher) {
                out.push(text);
            }
        }
        out
    }

    /// Create or replace a session file (atomic, mode 0600 in a 0700 folder)
    pub fn write(&self, id: &str, json_text: &str) -> Result<(), String> {
        if !is_valid_id(id) {
            return Err("Invalid session id".into());
        }
        let body = seal_with(&self.cipher()?, json_text)?;

        fs::create_dir_all(&self.dir).map_err(|e| e.to_string())?;
        restrict(&self.dir, 0o700);
        let target = self.file(id);
        let tmp = self.dir.join(format!("{id}.json.tmp"));
        write_private(&tmp, body.as_bytes())?;
        fs::rename(&tmp, &target).map_err(|e| e.to_string())
    }

    /// Whether a session file is on disk (readable or not)
    pub fn exists(&self, id: &str) -> bool {
        is_valid_id(id) && fs::symlink_metadata(self.file(id)).is_ok()
    }

    /// Deletes a session file and any half-written copy of it. An error means
    /// the session is still on disk, so the caller must not say it's gone.
    pub fn remove(&self, id: &str) -> Result<(), String> {
        if !is_valid_id(id) {
            return Err("Invalid session id".into());
        }
        let tmp = remove_if_there(&self.dir.join(format!("{id}.json.tmp")));
        remove_if_there(&self.file(id)).and(tmp)
    }

    /// Every session file, including ones that couldn't be read, except the
    /// ids in `keep`. Tries them all, then reports how many couldn't be deleted.
    pub fn remove_all(&self, keep: &HashSet<String>) -> Result<(), String> {
        let entries = match fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        };
        let mut failed = 0;
        let mut last = String::new();
        for entry in entries {
            let removed = entry.map_err(|e| e.to_string()).and_then(|entry| {
                let name = entry.file_name().to_string_lossy().to_string();
                let id = name.strip_suffix(".json").or_else(|| name.strip_suffix(".json.tmp"));
                if id.is_some_and(|id| !keep.contains(id)) {
                    remove_if_there(&entry.path())
                } else {
                    Ok(())
                }
            });
            if let Err(e) = removed {
                failed += 1;
                last = e;
            }
        }
        if failed > 0 {
            return Err(format!("{failed} session file(s) could not be deleted: {last}"));
        }
        Ok(())
    }
}

/// Deletes a file; one that is already gone counts as deleted
pub fn remove_if_there(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// `{ version: 2, encrypted: base64(nonce || AES-256-GCM) }` for `text`
fn seal_with(cipher: &Aes256Gcm, text: &str) -> Result<String, String> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let sealed = cipher.encrypt(&nonce, text.as_bytes()).map_err(|_| "Encryption failed".to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&sealed);
    Ok(json!({ "version": FILE_VERSION, "encrypted": b64().encode(blob) }).to_string())
}

/// Encrypts `text` with `key` in the same file format as the sessions
pub fn seal(key: &[u8; 32], text: &str) -> Result<String, String> {
    seal_with(&Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key)), text)
}

/// Whether `body` is a sealed file (whatever key it was sealed with)
pub fn is_sealed(body: &[u8]) -> bool {
    serde_json::from_slice::<Value>(body).ok().is_some_and(|v| v.get("encrypted").is_some_and(Value::is_string))
}

/// The text of a sealed file, or `None` if it isn't one or `key` can't open it
pub fn open(key: &[u8; 32], body: &[u8]) -> Option<String> {
    open_with(&Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key)), body)
}

fn read_file(path: &Path, cipher: &Aes256Gcm) -> Option<String> {
    open_with(cipher, &fs::read(path).ok()?)
}

fn open_with(cipher: &Aes256Gcm, body: &[u8]) -> Option<String> {
    let raw: Value = serde_json::from_slice(body).ok()?;
    if raw.get("version")?.as_u64()? != FILE_VERSION {
        return None;
    }
    let blob = b64().decode(raw.get("encrypted")?.as_str()?).ok()?;
    if blob.len() <= NONCE_LEN {
        return None;
    }
    let (nonce, sealed) = blob.split_at(NONCE_LEN);
    let plain = cipher.decrypt(Nonce::from_slice(nonce), sealed).ok()?;
    String::from_utf8(plain).ok()
}

/// Sets unix permissions (no-op elsewhere); errors are ignored
#[cfg(unix)]
pub fn restrict(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}
#[cfg(not(unix))]
pub fn restrict(_: &Path, _: u32) {}

/// Writes `data` to a file readable by this user only (mode 0600) and waits
/// until it is on the disk: callers then rename it over the previous version,
/// and a power cut must not leave an empty file in its place
pub fn write_private(path: &Path, data: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(path).map_err(|e| e.to_string())?;
    file.write_all(data).map_err(|e| e.to_string())?;
    file.sync_all().map_err(|e| e.to_string())?;
    restrict(path, 0o600);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "0b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b";

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ghost-vault-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir.join("sessions")
    }

    #[test]
    fn test_key_is_ignored_by_release_builds() {
        let known = Some(b64().encode([9u8; 32]).into());
        assert_eq!(test_key(false, known.clone()), None);
        assert_eq!(test_key(false, Some("not a key".into())), None);
        assert_eq!(test_key(true, known), Some(Some([9; 32])));
        assert_eq!(test_key(true, Some("not a key".into())), Some(None));
        assert_eq!(test_key(true, Some(b64().encode([1u8; 16]).into())), Some(None));
        assert_eq!(test_key(true, None), None);
    }

    #[test]
    fn ids_must_be_uuids() {
        assert!(is_valid_id(ID));
        assert!(!is_valid_id("../etc/passwd"));
        assert!(!is_valid_id("0b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2"));
        assert!(!is_valid_id("0b6a8f4e/3c2d-4e1f-9a8b-7c6d5e4f3a2b"));
    }

    #[test]
    fn writes_encrypted_private_files_and_reads_them_back() {
        let dir = temp_dir("rw");
        let vault = Vault::new(dir.clone(), Some([7; 32]));
        vault.write(ID, r#"{"id":"x","transcript":"hello there"}"#).unwrap();
        let text = fs::read_to_string(dir.join(format!("{ID}.json"))).unwrap();
        assert!(!text.contains("hello"));
        assert!(text.contains("\"version\":2"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(dir.join(format!("{ID}.json"))).unwrap().permissions().mode() & 0o777, 0o600);
            assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        }
        assert_eq!(vault.load_all(), vec![r#"{"id":"x","transcript":"hello there"}"#.to_string()]);
        // Another key can't read it (skipped, not deleted)
        assert!(Vault::new(dir.clone(), Some([8; 32])).load_all().is_empty());
        assert!(dir.join(format!("{ID}.json")).exists());
        vault.remove_all(&HashSet::new()).unwrap();
        assert!(vault.load_all().is_empty());
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn removing_reports_files_that_stay_on_disk() {
        let dir = temp_dir("remove");
        let vault = Vault::new(dir.clone(), Some([7; 32]));
        // Nothing saved yet: nothing left behind either
        assert_eq!(vault.remove(ID), Ok(()));
        assert_eq!(vault.remove_all(&HashSet::new()), Ok(()));
        assert!(vault.remove("../x").is_err());

        // A copy left half-written by a crash goes with the session
        vault.write(ID, "{}").unwrap();
        fs::write(dir.join(format!("{ID}.json.tmp")), "x").unwrap();
        assert_eq!(vault.remove(ID), Ok(()));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);

        // A folder in the file's place can't be removed as a file (this fails for root too)
        fs::create_dir(dir.join(format!("{ID}.json"))).unwrap();
        fs::write(dir.join("1b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b.json"), "x").unwrap();
        assert!(vault.remove(ID).is_err());
        assert!(vault.exists(ID));
        let keep = HashSet::from(["1b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b".to_string()]);
        assert!(vault.remove_all(&keep).is_err());
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2); // a kept id isn't touched
        assert!(vault.remove_all(&HashSet::new()).unwrap_err().starts_with("1 session file(s)"));
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1); // the others are still deleted
        fs::remove_dir_all(dir.parent().unwrap()).unwrap();
    }

    #[test]
    fn seal_and_open_round_trip_only_with_the_same_key() {
        let body = seal(&[3; 32], "my CV").unwrap();
        assert!(!body.contains("my CV"));
        assert!(is_sealed(body.as_bytes()));
        assert_eq!(open(&[3; 32], body.as_bytes()).as_deref(), Some("my CV"));
        assert_eq!(open(&[4; 32], body.as_bytes()), None);
        assert!(!is_sealed(br#"{"version":2,"docs":[]}"#));
        assert!(!is_sealed(b"not json"));
    }

    #[test]
    fn without_a_key_nothing_is_saved() {
        let dir = temp_dir("nokey");
        let vault = Vault::new(dir.clone(), None);
        assert!(!vault.encrypted());
        assert!(vault.write(ID, "{}").is_err());
        assert!(!dir.exists());
        assert!(Vault::new(dir, Some([1; 32])).write("bad", "{}").is_err());
    }
}
