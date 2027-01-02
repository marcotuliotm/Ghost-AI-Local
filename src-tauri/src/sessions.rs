//! Session history: what a session holds, how it's checked, searched and
//! exported, and the store over the encrypted files (`vault.rs`).
//!
//! The UI only sends a session to save and asks for summaries, one session or
//! its Markdown; the sanitizing (no screenshot or reasoning ever reaches the
//! disk), the search and the "deleted this run" rule live here.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{Number, Value};
use unicode_normalization::UnicodeNormalization;

use crate::legacy;
use crate::vault::{is_valid_id, Vault};

const SNIPPET_RADIUS: usize = 60;
pub const UNTITLED: &str = "Untitled session";

/// A chat message as kept in history: no screenshot (base64, large), no reasoning
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMessage {
    pub role: String, // user | assistant
    pub content: String,
    pub timestamp: Number,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub had_screenshot: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>, // notes
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stopped: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub started_at: Number,
    pub updated_at: Number,
    pub title: String,
    pub model: String,
    pub preset: String,
    /// Formatted with speaker names ("You: … / Maria: …")
    pub transcript: String,
    pub messages: Vec<SessionMessage>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub started_at: Number,
    pub updated_at: Number,
    pub title: String,
    pub model: String,
    pub preset: String,
    pub message_count: usize,
    pub has_transcript: bool,
    pub has_notes: bool,
    /// Search match in context
    #[serde(skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
}

fn number(v: Option<&Value>) -> Option<Number> {
    match v {
        Some(Value::Number(n)) => Some(n.clone()),
        _ => None,
    }
}

fn string(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_string()
}

/// Copies only the fields a SessionMessage may have, so nothing else (a
/// screenshot, reasoning) can reach the disk whatever the caller sends
fn sanitize_message(raw: &Value) -> Option<SessionMessage> {
    let m = raw.as_object()?;
    let role = m.get("role")?.as_str()?;
    if role != "user" && role != "assistant" {
        return None;
    }
    let content = m.get("content")?.as_str()?.to_string();
    let timestamp = number(m.get("timestamp"))?;
    let sources: Vec<String> = m
        .get("sources")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let notice = m.get("notice").and_then(Value::as_str).filter(|s| !s.is_empty());
    Some(SessionMessage {
        role: role.to_string(),
        content,
        timestamp,
        had_screenshot: (m.get("hadScreenshot") == Some(&Value::Bool(true))).then_some(true),
        kind: (m.get("kind").and_then(Value::as_str) == Some("notes")).then(|| "notes".to_string()),
        sources: (!sources.is_empty()).then_some(sources),
        stopped: (m.get("stopped") == Some(&Value::Bool(true))).then_some(true),
        notice: notice.map(str::to_string),
    })
}

/// Validates a session coming from the UI or from disk (None if malformed)
pub fn sanitize(raw: &Value) -> Option<Session> {
    let s = raw.as_object()?;
    let id = s.get("id")?.as_str()?;
    if !is_valid_id(id) {
        return None;
    }
    let messages = s
        .get("messages")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(sanitize_message).collect())
        .unwrap_or_default();
    let title = string(s.get("title"));
    Some(Session {
        id: id.to_string(),
        started_at: number(s.get("startedAt"))?,
        updated_at: number(s.get("updatedAt"))?,
        title: if title.is_empty() { UNTITLED.to_string() } else { title },
        model: string(s.get("model")),
        preset: string(s.get("preset")),
        transcript: string(s.get("transcript")),
        messages,
    })
}

pub fn summarize(s: &Session, snippet: Option<String>) -> SessionSummary {
    SessionSummary {
        id: s.id.clone(),
        started_at: s.started_at.clone(),
        updated_at: s.updated_at.clone(),
        title: s.title.clone(),
        model: s.model.clone(),
        preset: s.preset.clone(),
        message_count: s.messages.len(),
        has_transcript: !s.transcript.trim().is_empty(),
        has_notes: s.messages.iter().any(|m| m.kind.as_deref() == Some("notes")),
        snippet,
    }
}

fn is_combining_mark(c: char) -> bool {
    ('\u{0300}'..='\u{036f}').contains(&c)
}

/// Lower case without accents, so "reuniao" finds "reunião"
pub fn fold_text(text: &str) -> String {
    text.nfd().filter(|c| !is_combining_mark(*c)).collect::<String>().to_lowercase()
}

fn collapse_spaces(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Text around the first match of `query` (already folded) in `text`
fn snippet_around(text: &str, query: &str) -> Option<String> {
    // Fold char by char, remembering where each folded char came from, so the
    // snippet is cut from the original text (accents kept)
    let chars: Vec<char> = text.chars().collect();
    let mut folded: Vec<char> = Vec::with_capacity(chars.len());
    let mut origin: Vec<usize> = Vec::with_capacity(chars.len());
    let mut buf = [0u8; 4];
    for (i, c) in chars.iter().enumerate() {
        for f in fold_text(c.encode_utf8(&mut buf)).chars() {
            folded.push(f);
            origin.push(i);
        }
    }
    let q: Vec<char> = query.chars().collect();
    if q.is_empty() || q.len() > folded.len() {
        return None;
    }
    let at = (0..=folded.len() - q.len()).find(|&i| folded[i..i + q.len()] == q[..])?;
    let match_start = origin[at];
    let match_end = origin[at + q.len() - 1] + 1;
    let start = match_start.saturating_sub(SNIPPET_RADIUS);
    let end = (match_end + SNIPPET_RADIUS).min(chars.len());
    let middle: String = chars[start..end].iter().collect();
    Some(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        collapse_spaces(&middle),
        if end < chars.len() { "…" } else { "" }
    ))
}

fn updated(s: &Session) -> f64 {
    s.updated_at.as_f64().unwrap_or(0.0)
}

/// Sessions whose title, transcript or messages contain every word of `query`
/// (case- and accent-insensitive), newest first, each with a snippet of the
/// first word's match. An empty query lists them all.
pub fn search<'a>(sessions: impl IntoIterator<Item = &'a Session>, query: &str) -> Vec<SessionSummary> {
    let mut sorted: Vec<&Session> = sessions.into_iter().collect();
    sorted.sort_by(|a, b| updated(b).total_cmp(&updated(a)));
    let folded_query = fold_text(query);
    let words: Vec<&str> = folded_query.split_whitespace().collect();
    if words.is_empty() {
        return sorted.into_iter().map(|s| summarize(s, None)).collect();
    }
    let mut results = Vec::new();
    for s in sorted {
        let fields: Vec<&str> = [s.title.as_str(), s.transcript.as_str()]
            .into_iter()
            .chain(s.messages.iter().map(|m| m.content.as_str()))
            .collect();
        let haystack = fold_text(&fields.join("\n"));
        if !words.iter().all(|w| haystack.contains(w)) {
            continue;
        }
        let snippet = fields.iter().find_map(|f| snippet_around(f, words[0]));
        results.push(summarize(s, snippet));
    }
    results
}

/// "Monday, December 15, 2026 at 09:32 AM" in local time (as the UI showed it)
fn local_date(ms: f64) -> String {
    use chrono::{Local, TimeZone};
    match Local.timestamp_millis_opt(ms as i64).single() {
        Some(t) => t.format("%A, %B %-d, %Y at %I:%M %p").to_string(),
        None => String::new(),
    }
}

/// Markdown export of a whole session (Export .md in the History panel)
pub fn markdown(s: &Session) -> String {
    let when = local_date(s.started_at.as_f64().unwrap_or(0.0));
    let model = (!s.model.is_empty()).then(|| format!("Model: {}", s.model));
    let preset = (!s.preset.is_empty()).then(|| format!("Preset: {}", s.preset));
    let details: Vec<String> = [Some(when).filter(|w| !w.is_empty()), model, preset].into_iter().flatten().collect();
    let mut parts = vec![format!("# {}", s.title), format!("_{}_", details.join(" · "))];
    if !s.transcript.trim().is_empty() {
        parts.push("## Transcript".into());
        parts.push(s.transcript.trim().to_string());
    }
    if !s.messages.is_empty() {
        parts.push("## Chat".into());
        for m in &s.messages {
            let who = if m.role == "user" {
                "You"
            } else if m.kind.as_deref() == Some("notes") {
                "Ghost AI (meeting notes)"
            } else {
                "Ghost AI"
            };
            let shot = if m.had_screenshot == Some(true) { " _(with screenshot)_" } else { "" };
            parts.push(format!("**{who}**{shot}\n\n{}", m.content.trim()));
        }
    }
    format!("{}\n", parts.join("\n\n"))
}

/// Outcome of a save, as the UI expects it
#[derive(Debug, PartialEq, Serialize)]
pub struct SaveResult {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Outcome of importing the Electron app's sessions
#[derive(Debug, Default, PartialEq)]
pub struct ImportResult {
    pub imported: usize,
    pub failed: usize,
    /// Ids handled (imported or already here), to remember
    pub done: Vec<String>,
    pub error: Option<String>,
}

/// The encrypted files plus an in-memory copy of every session, loaded on first use
pub struct SessionStore {
    vault: Vault,
    sessions: Mutex<Option<HashMap<String, Session>>>,
    /// Deleted this run: the UI may still hold that session open and save it
    /// again on the next change; refusing lets it start a new one instead
    deleted: Mutex<HashSet<String>>,
    /// The Electron app's data folders: an imported session still has its
    /// original there, which goes when the session is deleted
    legacy_dirs: Vec<PathBuf>,
    /// The list of imported ids (`legacy::load_imported`)
    legacy_imported: PathBuf,
}

impl SessionStore {
    pub fn new(vault: Vault) -> Self {
        Self { vault, sessions: Mutex::new(None), deleted: Mutex::new(HashSet::new()), legacy_dirs: Vec::new(), legacy_imported: PathBuf::new() }
    }

    /// Deleting a session also deletes the copy the Electron app left in `dirs`
    pub fn with_legacy(mut self, dirs: Vec<PathBuf>, imported: PathBuf) -> Self {
        self.legacy_dirs = dirs;
        self.legacy_imported = imported;
        self
    }

    pub fn encrypted(&self) -> bool {
        self.vault.encrypted()
    }

    fn with_sessions<T>(&self, f: impl FnOnce(&mut HashMap<String, Session>) -> T) -> T {
        let mut guard = self.sessions.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(|| {
            let mut map = HashMap::new();
            for text in self.vault.load_all() {
                // Unreadable sessions are skipped
                if let Some(s) = serde_json::from_str::<Value>(&text).ok().as_ref().and_then(sanitize) {
                    map.insert(s.id.clone(), s);
                }
            }
            map
        });
        f(map)
    }

    fn write(&self, s: &Session) -> Result<(), String> {
        let text = serde_json::to_string(s).map_err(|e| e.to_string())?;
        self.vault.write(&s.id, &text)
    }

    pub fn save(&self, raw: &Value) -> SaveResult {
        let Some(session) = sanitize(raw) else {
            return SaveResult { success: false, deleted: None, error: None };
        };
        self.with_sessions(|map| {
            // Checked under the sessions lock: a save waiting for a delete to
            // finish must not write the deleted session back to the disk
            if self.deleted.lock().unwrap_or_else(|e| e.into_inner()).contains(&session.id) {
                return SaveResult { success: false, deleted: Some(true), error: None };
            }
            match self.write(&session) {
                Ok(()) => {
                    map.insert(session.id.clone(), session);
                    SaveResult { success: true, deleted: None, error: None }
                }
                Err(e) => SaveResult { success: false, deleted: None, error: Some(e) },
            }
        })
    }

    pub fn search(&self, query: &str) -> Vec<SessionSummary> {
        self.with_sessions(|map| search(map.values(), query))
    }

    pub fn get(&self, id: &str) -> Option<Session> {
        if !is_valid_id(id) {
            return None;
        }
        self.with_sessions(|map| map.get(id).cloned())
    }

    /// Deletes the file, then forgets the session. When the file can't be
    /// deleted the session stays listed and the error is returned: saying it's
    /// gone would leave a conversation on disk that comes back on the next start.
    /// The Electron app's copy of an imported session goes first: it is the same
    /// conversation, and in plain text if it was saved before encryption.
    pub fn delete(&self, id: &str) -> Result<(), String> {
        self.with_sessions(|map| {
            legacy::remove_copies(&self.legacy_dirs, id)?;
            self.vault.remove(id)?;
            map.remove(id);
            self.deleted.lock().unwrap_or_else(|e| e.into_inner()).insert(id.to_string());
            Ok(())
        })
    }

    /// Deletes every session file; sessions whose file is still there stay listed.
    /// The Electron app's copies of the imported sessions go too, including those
    /// of sessions deleted here earlier. Its sessions that were never imported
    /// (still offered by Import) are not touched.
    pub fn delete_all(&self) -> Result<(), String> {
        self.with_sessions(|map| {
            let mut ids: HashSet<String> = map.keys().cloned().collect();
            ids.extend(legacy::load_imported(&self.legacy_imported).into_iter().filter(|id| is_valid_id(id)));
            // A session whose copy is still there is kept, so it can be deleted again
            let mut keep = HashSet::new();
            let mut copies = Ok(());
            for id in ids {
                if let Err(e) = legacy::remove_copies(&self.legacy_dirs, &id) {
                    copies = Err(e);
                    keep.insert(id);
                }
            }
            let result = self.vault.remove_all(&keep).and(copies);
            let mut deleted = self.deleted.lock().unwrap_or_else(|e| e.into_inner());
            map.retain(|id, _| {
                let kept = self.vault.exists(id);
                if !kept {
                    deleted.insert(id.clone());
                }
                kept
            });
            result
        })
    }

    /// Saves the Electron app's sessions (`(id, JSON text)`), each through the
    /// same sanitizing as any save. Sessions already here are kept as they are.
    pub fn import(&self, items: &[(String, String)]) -> ImportResult {
        let mut out = ImportResult::default();
        self.with_sessions(|map| {
            for (id, data) in items {
                let session = serde_json::from_str::<Value>(data).ok().as_ref().and_then(sanitize);
                let Some(session) = session.filter(|s| &s.id == id) else {
                    out.failed += 1;
                    continue;
                };
                // Already here, or deleted while the import was reading the files
                if map.contains_key(id) || self.deleted.lock().unwrap_or_else(|e| e.into_inner()).contains(id) {
                    out.done.push(id.clone());
                    continue;
                }
                if let Err(e) = self.write(&session) {
                    out.error = Some(if e.is_empty() { "Could not save the imported sessions".into() } else { e });
                    break;
                }
                map.insert(id.clone(), session);
                out.done.push(id.clone());
                out.imported += 1;
            }
        });
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "0b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b";
    const ID2: &str = "1b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b";

    fn raw(over: Value) -> Value {
        let mut base = json!({
            "id": ID, "startedAt": 1000, "updatedAt": 2000, "title": "Budget call", "model": "qwen3.5:latest",
            "preset": "General", "transcript": "Maria: a reunião de orçamento é sexta\nYou: ok", "messages": []
        });
        for (k, v) in over.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    }

    fn session(over: Value) -> Session {
        sanitize(&raw(over)).unwrap()
    }

    #[test]
    fn accepts_valid_sessions_and_rejects_malformed_ones() {
        let s = session(json!({}));
        assert_eq!(serde_json::to_value(&s).unwrap(), raw(json!({})));
        assert!(sanitize(&raw(json!({ "id": "../../etc" }))).is_none());
        assert!(sanitize(&raw(json!({ "startedAt": "x" }))).is_none());
        assert!(sanitize(&Value::Null).is_none());
    }

    #[test]
    fn keeps_only_known_message_fields() {
        let s = session(json!({ "messages": [
            { "role": "user", "content": "Look", "timestamp": 1, "screenshot": "data:image/png;base64,AAAA", "hadScreenshot": true, "extra": 1 },
            { "role": "assistant", "content": "ok", "timestamp": 2, "thinking": "secret", "sources": ["cv.pdf", 3], "kind": "notes", "stopped": "yes" }
        ]}));
        assert_eq!(
            serde_json::to_value(&s.messages).unwrap(),
            json!([
                { "role": "user", "content": "Look", "timestamp": 1, "hadScreenshot": true },
                { "role": "assistant", "content": "ok", "timestamp": 2, "sources": ["cv.pdf"], "kind": "notes" }
            ])
        );
    }

    #[test]
    fn drops_invalid_messages_and_fills_missing_strings() {
        let s = sanitize(&json!({ "id": ID, "startedAt": 1, "updatedAt": 1, "messages": [
            { "role": "system", "content": "x", "timestamp": 1 }, { "role": "user", "content": "ok", "timestamp": 1 }, "junk"
        ]}))
        .unwrap();
        assert_eq!(s.messages.len(), 1);
        assert_eq!(s.title, UNTITLED);
        assert_eq!(s.transcript, "");
    }

    fn two() -> Vec<Session> {
        vec![
            session(json!({})),
            session(json!({ "id": ID2, "updatedAt": 3000, "title": "Interview", "transcript": "",
                "messages": [{ "role": "assistant", "content": "Talk about the React migration you led.", "timestamp": 0 }] })),
        ]
    }

    #[test]
    fn lists_everything_newest_first_for_an_empty_query() {
        let ids: Vec<String> = search(&two(), "  ").into_iter().map(|s| s.id).collect();
        assert_eq!(ids, [ID2, ID]);
    }

    #[test]
    fn matches_all_words_ignoring_case_and_accents() {
        let sessions = two();
        let hits = search(&sessions, "REUNIAO sexta");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, ID);
        assert!(hits[0].snippet.as_deref().unwrap().contains("reunião de orçamento"));
        assert!(search(&sessions, "reunião react").is_empty());
        let react = &search(&sessions, "react")[0];
        assert_eq!((react.id.as_str(), react.message_count, react.has_transcript), (ID2, 1, false));
    }

    #[test]
    fn cuts_long_snippets_around_the_match() {
        let long = session(json!({ "transcript": format!("{}needle{}", "x ".repeat(200), " y".repeat(200)) }));
        let snippet = search([&long], "needle")[0].snippet.clone().unwrap();
        assert!(snippet.starts_with('…'));
        assert!(snippet.ends_with('…'));
        assert!(snippet.chars().count() < 160);
    }

    #[test]
    fn folds_accents() {
        assert_eq!(fold_text("Ação É"), "acao e");
    }

    #[test]
    fn exports_transcript_and_chat() {
        let md = markdown(&session(json!({ "messages": [
            { "role": "user", "content": "Look", "timestamp": 0, "hadScreenshot": true },
            { "role": "assistant", "content": "## Summary\nShipped.", "timestamp": 0, "kind": "notes" }
        ]})));
        assert!(md.contains("# Budget call"));
        assert!(md.contains("Model: qwen3.5:latest · Preset: General"));
        assert!(md.contains("## Transcript\n\nMaria: a reunião de orçamento é sexta"));
        assert!(md.contains("**You** _(with screenshot)_\n\nLook"));
        assert!(md.contains("**Ghost AI (meeting notes)**\n\n## Summary"));
    }

    fn store(dir: &std::path::Path) -> SessionStore {
        SessionStore::new(Vault::new(dir.to_path_buf(), Some([7u8; 32])))
    }

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ghost-sessions-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn store_saves_sanitized_sessions_and_reads_them_back() {
        let dir = temp_dir("save");
        let s = store(&dir);
        let with_shot = raw(json!({ "messages": [{ "role": "user", "content": "q", "timestamp": 1, "screenshot": "data:x" }] }));
        assert_eq!(s.save(&with_shot), SaveResult { success: true, deleted: None, error: None });
        assert!(!s.save(&json!({ "id": "../x" })).success);
        let reopened = store(&dir);
        assert!(reopened.vault.load_all().iter().all(|t| !t.contains("data:x")));
        assert_eq!(reopened.get(ID).unwrap().transcript, "Maria: a reunião de orçamento é sexta\nYou: ok");
        assert_eq!(reopened.search("orcamento").len(), 1);
        assert!(reopened.search("missing").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn store_refuses_sessions_deleted_this_run() {
        let dir = temp_dir("delete");
        let s = store(&dir);
        s.save(&raw(json!({})));
        s.delete(ID).unwrap();
        assert!(s.vault.load_all().is_empty());
        assert_eq!(s.save(&raw(json!({}))).deleted, Some(true));
        s.save(&raw(json!({ "id": ID2 })));
        s.delete_all().unwrap();
        assert!(s.vault.load_all().is_empty());
        assert!(s.search("").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Puts a folder where the session's file was, which can't be deleted as a file
    fn block_delete(dir: &std::path::Path, id: &str) {
        let file = dir.join(format!("{id}.json"));
        std::fs::remove_file(&file).unwrap();
        std::fs::create_dir(&file).unwrap();
    }

    #[test]
    fn a_session_still_on_disk_is_not_reported_as_deleted() {
        let dir = temp_dir("delete-fails");
        let s = store(&dir);
        s.save(&raw(json!({})));
        s.save(&raw(json!({ "id": ID2 })));
        block_delete(&dir, ID);
        assert!(s.delete(ID).is_err());
        assert!(s.get(ID).is_some());
        assert!(s.delete("../x").is_err());

        assert!(s.delete_all().is_err());
        let left: Vec<String> = s.search("").into_iter().map(|x| x.id).collect();
        assert_eq!(left, [ID]); // the one that could be deleted is gone
        assert_eq!(s.save(&raw(json!({ "id": ID2 }))).deleted, Some(true));

        std::fs::remove_dir(dir.join(format!("{ID}.json"))).unwrap();
        assert!(s.delete(ID).is_ok()); // trying again works
        assert!(s.search("").is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_save_waiting_for_a_delete_does_not_bring_the_session_back() {
        let dir = temp_dir("delete-race");
        let s = store(&dir);
        s.save(&raw(json!({})));
        std::thread::scope(|scope| {
            // Stand in for a delete in progress: it holds the sessions lock
            let mut deleting = s.sessions.lock().unwrap();
            let save = scope.spawn(|| s.save(&raw(json!({}))));
            std::thread::sleep(std::time::Duration::from_millis(100));
            s.vault.remove(ID).unwrap();
            deleting.as_mut().unwrap().remove(ID);
            s.deleted.lock().unwrap().insert(ID.to_string());
            drop(deleting);
            assert_eq!(save.join().unwrap().deleted, Some(true));
        });
        assert!(!s.vault.exists(ID));
        let _ = std::fs::remove_dir_all(&dir);
    }

    const ID3: &str = "2b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b";

    /// A store with ID and ID2 imported from an Electron folder that also
    /// holds ID3, never imported. Returns (base folder, Electron sessions folder, store).
    fn imported_store(name: &str) -> (PathBuf, PathBuf, SessionStore) {
        let base = temp_dir(name);
        let old = base.join("electron").join("sessions");
        std::fs::create_dir_all(&old).unwrap();
        for id in [ID, ID2, ID3] {
            std::fs::write(old.join(format!("{id}.json")), raw(json!({ "id": id })).to_string()).unwrap();
        }
        let list = base.join("imported.json");
        let s = store(&base.join("sessions")).with_legacy(vec![base.join("electron")], list.clone());
        let items = [ID, ID2].map(|id| (id.to_string(), std::fs::read_to_string(old.join(format!("{id}.json"))).unwrap()));
        let done = s.import(&items).done;
        assert_eq!(done.len(), 2);
        legacy::save_imported(&list, &done.into_iter().collect()).unwrap();
        (base, old, s)
    }

    fn files(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().to_string()).collect();
        names.sort();
        names
    }

    #[test]
    fn deleting_an_imported_session_deletes_the_electron_copy() {
        let (base, old, s) = imported_store("legacy-delete");
        s.delete(ID).unwrap();
        assert_eq!(files(&old), [format!("{ID2}.json"), format!("{ID3}.json")]);
        // An import that had already read the file doesn't bring it back
        let res = s.import(&[(ID.to_string(), raw(json!({})).to_string())]);
        assert_eq!((res.imported, res.failed, res.done.len()), (0, 0, 1));
        assert!(s.get(ID).is_none() && !s.vault.exists(ID));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn deleting_all_leaves_only_electron_sessions_never_imported() {
        let (base, old, s) = imported_store("legacy-delete-all");
        // Deleted by an older version, which left the Electron copy behind
        s.vault.remove(ID).unwrap();
        s.sessions.lock().unwrap().as_mut().unwrap().remove(ID);
        s.delete_all().unwrap();
        assert_eq!(files(&old), [format!("{ID3}.json")]);
        assert!(s.search("").is_empty());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_session_whose_electron_copy_stays_is_not_reported_as_deleted() {
        let (base, old, s) = imported_store("legacy-delete-fails");
        block_delete(&old, ID);
        assert!(s.delete(ID).unwrap_err().contains("Electron"));
        assert!(s.get(ID).is_some() && s.vault.exists(ID));
        assert!(s.delete_all().unwrap_err().contains("Electron"));
        let left: Vec<String> = s.search("").into_iter().map(|x| x.id).collect();
        assert_eq!(left, [ID]);
        std::fs::remove_dir(old.join(format!("{ID}.json"))).unwrap();
        s.delete_all().unwrap(); // trying again works
        assert!(s.search("").is_empty());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn store_imports_legacy_sessions_keeping_existing_ones() {
        let dir = temp_dir("import");
        let s = store(&dir);
        s.save(&raw(json!({ "id": ID2, "title": "Already here" })));
        let items = vec![
            (ID.to_string(), raw(json!({ "messages": [{ "role": "user", "content": "q", "timestamp": 1, "screenshot": "data:x" }] })).to_string()),
            (ID2.to_string(), raw(json!({ "id": ID2, "title": "Old copy" })).to_string()),
            ("2b6a8f4e-3c2d-4e1f-9a8b-7c6d5e4f3a2b".to_string(), "not json".to_string()),
        ];
        let res = s.import(&items);
        assert_eq!((res.imported, res.failed, res.error.clone()), (1, 1, None));
        let mut done = res.done.clone();
        done.sort();
        assert_eq!(done, [ID, ID2]);
        assert_eq!(s.get(ID2).unwrap().title, "Already here");
        assert!(s.get(ID).unwrap().messages[0].had_screenshot.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
