//! Importing the Electron app's saved sessions (userData/sessions/<uuid>.json).
//!
//! Those files are `{ version: 1, encrypted: <base64> }` where the data is
//! Electron's `safeStorage.encryptString` output, i.e. Chromium's OSCrypt
//! "v10" format: AES-128-CBC with a key derived (PBKDF2-HMAC-SHA1, salt
//! "saltysalt", 1003 rounds) from a password Electron keeps in the macOS
//! Keychain ("<app name> Safe Storage"), IV of 16 spaces. Files from before
//! encryption are plain session JSON. Reading that Keychain item makes macOS
//! ask the user once, so it only happens when they click Import.
//!
//! The decrypted JSON goes to the UI, which sanitizes it with the same rules
//! as every other session (src/lib/sessions.ts) and saves it in the vault.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use base64::Engine as _;
use serde_json::Value;

use crate::vault::{is_valid_id, remove_if_there};

type Aes128CbcDec = cbc::Decryptor<aes::Aes128>;

const PREFIX: &[u8] = b"v10";
const SALT: &[u8] = b"saltysalt";
const ROUNDS: u32 = 1003;
const IV: [u8; 16] = [b' '; 16];

/// Keychain services Electron may have used: the app name comes from
/// package.json (`ghost-ai`) or the packaged app's product name (`Ghost AI`)
pub const KEYCHAIN_SERVICES: [&str; 2] = ["ghost-ai Safe Storage", "Ghost AI Safe Storage"];

/// The Electron session files in `data_dirs` (each an Electron userData
/// folder), by id, leaving out ids in `skip`
pub fn find(data_dirs: &[PathBuf], skip: &BTreeSet<String>) -> Vec<(String, PathBuf)> {
    let mut out: Vec<(String, PathBuf)> = Vec::new();
    for dir in data_dirs {
        let Ok(entries) = fs::read_dir(dir.join("sessions")) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(id) = path.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".json")) else { continue };
            if is_valid_id(id) && !skip.contains(id) && !out.iter().any(|(i, _)| i == id) {
                out.push((id.to_string(), path));
            }
        }
    }
    out.sort();
    out
}

/// Deletes the Electron app's files of session `id` in every folder of
/// `data_dirs`, half-written ones included. An error means one is still there.
pub fn remove_copies(data_dirs: &[PathBuf], id: &str) -> Result<(), String> {
    if !is_valid_id(id) {
        return Err("Invalid session id".into());
    }
    let mut result = Ok(());
    for dir in data_dirs {
        for name in [format!("{id}.json"), format!("{id}.json.tmp")] {
            if let Err(e) = remove_if_there(&dir.join("sessions").join(name)) {
                result = Err(format!("the Electron version's copy could not be deleted: {e}"));
            }
        }
    }
    result
}

/// Session JSON of one Electron file: plain, or decrypted with one of
/// `passwords` (Keychain secrets); None when none of them opens it
pub fn read(path: &Path, passwords: &[Vec<u8>]) -> Option<String> {
    let text = fs::read_to_string(path).ok()?;
    let raw: Value = serde_json::from_str(&text).ok()?;
    match raw.get("encrypted").and_then(Value::as_str) {
        Some(encoded) => {
            let data = base64::engine::general_purpose::STANDARD.decode(encoded).ok()?;
            passwords.iter().find_map(|p| decrypt(&data, p)).and_then(|plain| String::from_utf8(plain).ok())
        }
        None if raw.get("id").is_some() => Some(text),
        None => None,
    }
}

/// OSCrypt v10 decryption
pub fn decrypt(data: &[u8], password: &[u8]) -> Option<Vec<u8>> {
    let body = data.strip_prefix(PREFIX)?;
    let mut key = [0u8; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password, SALT, ROUNDS, &mut key);
    Aes128CbcDec::new(&key.into(), &IV.into()).decrypt_padded_vec_mut::<Pkcs7>(body).ok()
}

/// The Electron app's safeStorage passwords from the Keychain (macOS asks the
/// user before handing over another app's item). Any account matches: the
/// accounts are listed first (macOS refuses to return the data of every
/// match in one search), then each password is read on its own.
#[cfg(target_os = "macos")]
pub fn keychain_passwords() -> Vec<Vec<u8>> {
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::passwords::get_generic_password;
    let mut out = Vec::new();
    for service in KEYCHAIN_SERVICES {
        let found = ItemSearchOptions::new()
            .class(ItemClass::generic_password())
            .service(service)
            .load_attributes(true)
            .limit(Limit::All)
            .search();
        let accounts: Vec<String> = match found {
            Ok(items) => items.iter().filter_map(|i| i.simplify_dict()?.get("acct").cloned()).collect(),
            Err(e) => {
                eprintln!("[import] Keychain \"{service}\": {e}");
                Vec::new()
            }
        };
        for account in accounts {
            match get_generic_password(service, &account) {
                Ok(password) if !out.contains(&password) => {
                    eprintln!("[import] Keychain \"{service}\" / \"{account}\": password read");
                    out.push(password)
                }
                Ok(_) => {}
                Err(e) => eprintln!("[import] Keychain \"{service}\" / \"{account}\": {e}"),
            }
        }
    }
    out
}

/// Elsewhere the Electron app's key isn't reachable (DPAPI / Secret Service):
/// only its plain sessions from before encryption can be imported
#[cfg(not(target_os = "macos"))]
pub fn keychain_passwords() -> Vec<Vec<u8>> {
    Vec::new()
}

/// Ids already imported (or removed after an import), so they aren't offered again
pub fn load_imported(file: &Path) -> BTreeSet<String> {
    fs::read_to_string(file).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

pub fn save_imported(file: &Path, ids: &BTreeSet<String>) -> Result<(), String> {
    let tmp = file.with_extension("tmp");
    fs::write(&tmp, serde_json::to_string(ids).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(&tmp, file).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    // Made outside Rust, like Electron does it:
    //   key = hashlib.pbkdf2_hmac('sha1', b'peanuts', b'saltysalt', 1003, 16)
    //   openssl enc -aes-128-cbc -K <key hex> -iv 20202020202020202020202020202020
    // over {"id":"…","title":"Imported"}, prefixed with b"v10", base64
    const FIXTURE: &str = "djEwUU7mV/LzysmVQ7PxD+ZlPFI68jRq61yd0Y5IQLaIRh3uTBSRkM5d9AMFpuGA0iRy0tswwwN3i0pKMz7+yRNUGXcbLkcx1K/ELuF/g1uhchs=";
    const ID: &str = "0f9c4f1e-8f6a-4b7e-9d2a-3c5b6a7d8e9f";

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ghost-legacy-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sessions")).unwrap();
        dir
    }

    #[test]
    fn decrypts_electron_safe_storage_files() {
        let dir = temp_dir("decrypt");
        let file = dir.join("sessions").join(format!("{ID}.json"));
        fs::write(&file, format!(r#"{{"version":1,"encrypted":"{FIXTURE}"}}"#)).unwrap();
        let text = read(&file, &[b"wrong".to_vec(), b"peanuts".to_vec()]).unwrap();
        let session: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(session["id"], ID);
        assert_eq!(session["title"], "Imported");
        assert_eq!(read(&file, &[b"wrong".to_vec()]), None);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn removes_only_the_copies_of_one_session() {
        let (a, b) = (temp_dir("rm-a"), temp_dir("rm-b"));
        let other = "1a2b3c4d-1111-4222-8333-444455556666";
        for dir in [&a, &b] {
            for name in [format!("{ID}.json"), format!("{ID}.json.tmp"), format!("{other}.json")] {
                fs::write(dir.join("sessions").join(name), "{}").unwrap();
            }
        }
        fs::write(a.join("settings.json"), "{}").unwrap();
        let dirs = [a.clone(), b.clone(), a.join("missing")];
        assert!(remove_copies(&dirs, "../settings").is_err());
        assert_eq!(remove_copies(&dirs, ID), Ok(()));
        assert_eq!(remove_copies(&dirs, ID), Ok(())); // already gone
        for dir in [&a, &b] {
            let left: Vec<_> = fs::read_dir(dir.join("sessions")).unwrap().map(|e| e.unwrap().file_name()).collect();
            assert_eq!(left, [format!("{other}.json").as_str()]);
        }
        assert!(a.join("settings.json").exists());
        fs::remove_dir_all(&a).unwrap();
        fs::remove_dir_all(&b).unwrap();
    }

    #[test]
    fn finds_session_files_and_reads_plain_ones() {
        let (a, b) = (temp_dir("a"), temp_dir("b"));
        let other = "1a2b3c4d-1111-4222-8333-444455556666";
        fs::write(a.join("sessions").join(format!("{ID}.json")), format!(r#"{{"id":"{ID}","title":"Plain"}}"#)).unwrap();
        fs::write(b.join("sessions").join(format!("{other}.json")), "{}").unwrap();
        fs::write(b.join("sessions").join(format!("{ID}.json")), "{}").unwrap(); // same id: first folder wins
        fs::write(b.join("sessions").join("notes.json"), "{}").unwrap();
        let found = find(&[a.clone(), b.clone()], &BTreeSet::new());
        assert_eq!(found.iter().map(|(i, _)| i.as_str()).collect::<Vec<_>>(), vec![ID, other]);
        assert!(found[0].1.starts_with(&a));
        assert!(read(&found[0].1, &[]).unwrap().contains("Plain"));
        assert_eq!(read(&found[1].1, &[]), None);

        let skip: BTreeSet<String> = [ID.to_string()].into();
        assert_eq!(find(&[a.clone(), b.clone()], &skip).len(), 1);
        let list = a.join("imported.json");
        save_imported(&list, &skip).unwrap();
        assert_eq!(load_imported(&list), skip);
        assert!(load_imported(&a.join("missing.json")).is_empty());
        fs::remove_dir_all(&a).unwrap();
        fs::remove_dir_all(&b).unwrap();
    }
}
