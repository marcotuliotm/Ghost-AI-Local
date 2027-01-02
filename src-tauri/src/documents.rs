//! The user's own documents (CV, job description, agenda, notes) for
//! retrieval: chunking, keyword ranking (BM25) and the index file
//! (`<data>/documents/index.json`, encrypted like the sessions). File
//! reading is in `docs.rs`.
//!
//! Search is keyword-only: no embeddings, no model, nothing leaves the
//! machine. When every enabled document fits the prompt budget, all of it is
//! sent and ranking isn't needed at all.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::diarize::{normalize_words, text_similarity};
use crate::docs;

pub const MAX_CHUNKS_PER_DOCUMENT: usize = 2000;
/// ~150 tokens: one topic per excerpt, still a full thought
pub const CHUNK_CHARS: usize = 600;
/// Every excerpt repeats its section's title, so a title's length is
/// multiplied by the number of excerpts: without a limit, a 2 MB file with a
/// 1 MB "title" needed tens of GB and took the app down. Longer lines are text.
const MAX_HEADING_CHARS: usize = 200;
pub const TOP_K: usize = 6;
/// Same estimate as src/lib/context.ts (~4 characters per token)
const CHARS_PER_TOKEN: usize = 4;
/// Excerpts this similar to one already chosen add nothing (repeated headers,
/// a section pasted twice) and would crowd out other relevant text
const DUPLICATE_SIMILARITY: f32 = 0.85;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredChunk {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredDocument {
    pub id: String,
    pub name: String,
    pub ext: String,
    pub size: u64,
    pub added_at: serde_json::Number,
    pub enabled: bool,
    pub chunks: Vec<StoredChunk>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DocumentInfo {
    pub id: String,
    pub name: String,
    pub ext: String,
    pub size: u64,
    pub added_at: serde_json::Number,
    pub enabled: bool,
    pub chunk_count: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RetrievedChunk {
    pub doc_name: String,
    pub text: String,
    pub score: f64,
}

#[derive(Debug, Serialize)]
pub struct AddError {
    pub name: String,
    pub error: String,
}

#[derive(Debug, Default, Serialize)]
pub struct AddResult {
    pub added: Vec<DocumentInfo>,
    pub errors: Vec<AddError>,
}

/// `docs` is required: JSON without it isn't an index, and reading it as an
/// empty one would let the next save replace it
#[derive(Deserialize)]
struct IndexFile {
    docs: Vec<StoredDocument>,
}

pub fn estimate_tokens(text: &str) -> usize {
    text.chars().count().div_ceil(CHARS_PER_TOKEN)
}

/// Prompt cost of one excerpt (text + its [document] label), as chunkTokens in src/lib/rag.ts
pub fn chunk_tokens(doc_name: &str, text: &str) -> usize {
    estimate_tokens(text) + estimate_tokens(doc_name) + 4
}

/// "# Title" ... "###### Title" -> "Title" (at most `MAX_HEADING_CHARS`)
fn heading(line: &str) -> Option<String> {
    let hashes = line.chars().take_while(|&c| c == '#').count();
    if !(1..=6).contains(&hashes) {
        return None;
    }
    let rest = &line[hashes..];
    if !rest.starts_with(|c: char| c.is_whitespace()) {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    let too_long = title.chars().nth(MAX_HEADING_CHARS).is_some();
    (!title.is_empty() && !too_long).then(|| title.to_string())
}

fn split_sentences(p: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut chars = p.chars().peekable();
    while let Some(c) = chars.next() {
        current.push(c);
        if matches!(c, '.' | '!' | '?') && chars.peek().is_some_and(|n| n.is_whitespace()) {
            while chars.peek().is_some_and(|n| n.is_whitespace()) {
                chars.next();
            }
            out.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

/// Split text into ~`max_chars` excerpts. Markdown headings are hard
/// boundaries and each excerpt starts with its section title for context.
/// Within a section paragraphs are packed together; a paragraph longer than
/// the limit is split by sentences, and a sentence by characters.
pub fn chunk_text(text: &str, max_chars: usize) -> Vec<String> {
    let mut sections: Vec<(String, Vec<String>)> = vec![(String::new(), Vec::new())];
    let mut buffer: Vec<&str> = Vec::new();
    fn flush(buffer: &mut Vec<&str>, sections: &mut [(String, Vec<String>)]) {
        let p = buffer.join(" ").split_whitespace().collect::<Vec<_>>().join(" ");
        if !p.is_empty() {
            sections.last_mut().unwrap().1.push(p);
        }
        buffer.clear();
    }
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    for line in normalized.split('\n') {
        if let Some(title) = heading(line) {
            flush(&mut buffer, &mut sections);
            sections.push((title, Vec::new()));
        } else if line.trim().is_empty() {
            flush(&mut buffer, &mut sections);
        } else {
            buffer.push(line);
        }
    }
    flush(&mut buffer, &mut sections);

    let mut chunks = Vec::new();
    for (title, paragraphs) in sections {
        if paragraphs.is_empty() {
            continue;
        }
        let prefix = if title.is_empty() { String::new() } else { format!("{title}: ") };
        let room = max_chars.saturating_sub(prefix.chars().count()).max(50);
        let mut pieces: Vec<String> = Vec::new();
        for p in paragraphs {
            if p.chars().count() <= room {
                pieces.push(p);
                continue;
            }
            for sentence in split_sentences(&p) {
                let chars: Vec<char> = sentence.chars().collect();
                if chars.len() <= room {
                    pieces.push(sentence);
                } else {
                    pieces.extend(chars.chunks(room).map(|c| c.iter().collect::<String>()));
                }
            }
        }
        let mut current = String::new();
        for piece in pieces {
            let len = current.chars().count();
            if !current.is_empty() && len + 1 + piece.chars().count() > room {
                chunks.push(format!("{prefix}{current}"));
                current = piece;
            } else if current.is_empty() {
                current = piece;
            } else {
                current.push(' ');
                current.push_str(&piece);
            }
        }
        if !current.is_empty() {
            chunks.push(format!("{prefix}{current}"));
        }
    }
    chunks
}

/// Function words that carry no meaning for retrieval (EN / PT / ES)
const STOPWORDS: &str = "a an and are as at be been but by can could did do does for from had has have he her his how i if in into is it its \
me my no not of on or our she so than that the their them then there these they this to too us was we were what when \
where which who why will with would you your \
o os as um uma uns umas de do da dos das em no na nos nas por para com sem que e ou se mas como mais muito ja nao sim \
eu tu ele ela nos vos eles elas meu minha seu sua isso isto aquilo esse essa este esta ao aos foi ser ter tem sao esta \
el la los las un una unos unas del al y o pero con sin por para es son fue lo le les su sus mi mis tu tus yo";

fn stopwords() -> &'static HashSet<&'static str> {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| STOPWORDS.split_whitespace().collect())
}

/// Light stemming: drop a plural "s" (holidays -> holiday, projetos -> projeto)
fn stem(word: String) -> String {
    if word.chars().count() > 4 && word.ends_with('s') && !word.ends_with("ss") {
        word[..word.len() - 1].to_string()
    } else {
        word
    }
}

pub fn tokenize(text: &str) -> Vec<String> {
    normalize_words(text)
        .into_iter()
        .filter(|w| w.chars().count() > 1 && !stopwords().contains(w.as_str()))
        .map(stem)
        .collect()
}

/// BM25 scores of `query` against each document (token lists)
pub fn bm25_scores(query: &[String], docs: &[Vec<String>]) -> Vec<f64> {
    let (k1, b) = (1.2, 0.75);
    let n = docs.len();
    if n == 0 || query.is_empty() {
        return vec![0.0; n];
    }
    let total: usize = docs.iter().map(Vec::len).sum();
    let avg_len = if total == 0 { 1.0 } else { total as f64 / n as f64 };
    let mut df: HashMap<&str, usize> = HashMap::new();
    for d in docs {
        for t in d.iter().map(String::as_str).collect::<HashSet<_>>() {
            *df.entry(t).or_default() += 1;
        }
    }
    let terms: HashSet<&str> = query.iter().map(String::as_str).collect();
    docs.iter()
        .map(|d| {
            if d.is_empty() {
                return 0.0;
            }
            let mut tf: HashMap<&str, usize> = HashMap::new();
            for t in d {
                *tf.entry(t.as_str()).or_default() += 1;
            }
            terms
                .iter()
                .filter_map(|t| {
                    let f = *tf.get(t)? as f64;
                    let nt = *df.get(t).unwrap_or(&0) as f64;
                    let idf = (1.0 + (n as f64 - nt + 0.5) / (nt + 0.5)).ln();
                    Some(idf * (f * (k1 + 1.0)) / (f + k1 * (1.0 - b + b * d.len() as f64 / avg_len)))
                })
                .sum()
        })
        .collect()
}

/// Best `k` chunks for `query`, scores normalized to 0-1 by the best one.
/// Chunks with no matching word are left out, and so are near-duplicates of a
/// better-ranked chunk.
pub fn rank_chunks(query: &str, chunks: &[(&str, &str, &[String])], k: usize) -> Vec<RetrievedChunk> {
    let tokens: Vec<Vec<String>> = chunks.iter().map(|c| c.2.to_vec()).collect();
    let scores = bm25_scores(&tokenize(query), &tokens);
    let max = scores.iter().cloned().fold(0.0, f64::max);
    if max <= 0.0 {
        return Vec::new();
    }
    let mut order: Vec<usize> = (0..chunks.len()).filter(|&i| scores[i] > 0.0).collect();
    order.sort_by(|&a, &b| scores[b].partial_cmp(&scores[a]).unwrap_or(std::cmp::Ordering::Equal));
    let mut picked: Vec<RetrievedChunk> = Vec::new();
    for i in order {
        if picked.len() >= k {
            break;
        }
        let (doc_name, text, _) = chunks[i];
        if picked.iter().any(|p| text_similarity(&p.text, text) >= DUPLICATE_SIMILARITY) {
            continue;
        }
        picked.push(RetrievedChunk { doc_name: doc_name.to_string(), text: text.to_string(), score: scores[i] / max });
    }
    picked
}

fn info(d: &StoredDocument) -> DocumentInfo {
    DocumentInfo {
        id: d.id.clone(),
        name: d.name.clone(),
        ext: d.ext.clone(),
        size: d.size,
        added_at: d.added_at.clone(),
        enabled: d.enabled,
        chunk_count: d.chunks.len(),
    }
}

/// A random id in UUID form (v4)
fn new_id() -> String {
    use aes_gcm::aead::rand_core::RngCore;
    let mut b = [0u8; 16];
    aes_gcm::aead::OsRng.fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

fn now_millis() -> serde_json::Number {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    serde_json::Number::from(ms)
}

struct Loaded {
    /// Key for the index file. `None` (no key store, or Keychain access
    /// denied): nothing is written, new documents last until the app quits
    key: Option<[u8; 32]>,
    /// Documents added without a key: only in memory, never on disk
    memory_only: HashSet<String>,
    /// Why the saved index couldn't be opened (no key for it, a read error, a
    /// damaged file). While set, nothing is saved over it
    blocked: Option<String>,
    docs: Vec<StoredDocument>,
    tokens: HashMap<String, Vec<Vec<String>>>,
}

/// The document index, loaded on first use and written back on every change.
/// It holds the documents' text, so it is encrypted with the same key as the
/// sessions (`vault::system_key`, read on first use like the sessions).
pub struct DocumentStore {
    dir: PathBuf,
    key: fn() -> Option<[u8; 32]>,
    state: Mutex<Option<Loaded>>,
}

const LOCKED: &str = "Your saved documents can't be unlocked (Keychain), so changes aren't saved.";
const DAMAGED: &str = "Your saved documents file is damaged, so it was left as it is and changes aren't saved. \
To start over, quit Ghost AI and move this file somewhere else:";
const NO_KEY: &str = "Encryption is not available (Keychain), so document changes aren't saved to disk.";

impl DocumentStore {
    pub fn new(dir: PathBuf, key: fn() -> Option<[u8; 32]>) -> Self {
        Self { dir, key, state: Mutex::new(None) }
    }

    fn with<R>(&self, f: impl FnOnce(&mut Loaded) -> R) -> R {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let loaded = guard.get_or_insert_with(|| {
            let key = (self.key)();
            // Older indexes may carry embeddings and other fields: ignored, dropped on the next save
            let parse = |text: String| {
                serde_json::from_str::<IndexFile>(&text)
                    .map(|index| index.docs)
                    .map_err(|_| format!("{DAMAGED} {}", self.dir.join("index.json").display()))
            };
            let (index, plain) = match docs::load_index(&self.dir, key.as_ref()) {
                docs::Index::Text(text) => (parse(text), false),
                docs::Index::Plain(text) => (parse(text), true),
                docs::Index::Missing => (Ok(Vec::new()), false),
                docs::Index::Locked => (Err(LOCKED.into()), false),
                docs::Index::Unreadable(e) => {
                    (Err(format!("Your saved documents can't be read, so changes aren't saved. Quit and reopen Ghost AI to try again ({e}).")), false)
                }
            };
            // A plain-text index is encrypted now, not on the next change
            // (one that can't be parsed is left as it is)
            let encrypt_now = plain && key.is_some() && index.is_ok();
            let (docs, blocked) = match index {
                Ok(docs) => (docs, None),
                Err(why) => (Vec::new(), Some(why)),
            };
            let loaded = Loaded { key, memory_only: HashSet::new(), blocked, docs, tokens: HashMap::new() };
            if encrypt_now {
                if let Err(e) = Self::save(&loaded, &self.dir) {
                    eprintln!("[documents] Could not encrypt the plain-text index: {e}");
                }
            }
            loaded
        });
        f(loaded)
    }

    fn save(loaded: &Loaded, dir: &std::path::Path) -> Result<(), String> {
        if let Some(why) = &loaded.blocked {
            return Err(why.clone());
        }
        let key = loaded.key.as_ref().ok_or(NO_KEY)?;
        let text = serde_json::to_string(&serde_json::json!({ "version": 2, "docs": loaded.docs })).map_err(|e| e.to_string())?;
        docs::save_index(dir, &text, key)
    }

    pub fn list(&self) -> Vec<DocumentInfo> {
        self.with(|l| l.docs.iter().map(info).collect())
    }

    /// Why the saved documents aren't in the list, when the index couldn't be opened
    pub fn problem(&self) -> Option<String> {
        self.with(|l| l.blocked.clone())
    }

    pub fn has_enabled(&self) -> bool {
        self.with(|l| l.docs.iter().any(|d| d.enabled))
    }

    /// Chunk and store the files the user picked (as read by `docs::read`).
    /// When they can't be saved they still work until the app quits, and
    /// `errors` says so.
    pub fn add(&self, files: Vec<docs::ReadFile>) -> AddResult {
        let mut result = AddResult::default();
        let save_error = self.with(|l| {
            if let Some(why) = &l.blocked {
                result.errors = files.into_iter().map(|f| AddError { name: f.name, error: why.clone() }).collect();
                return Ok(());
            }
            for file in files {
                let Some(text) = file.text.filter(|_| file.error.is_none()) else {
                    let error = file.error.unwrap_or_else(|| "Could not read the file".into());
                    result.errors.push(AddError { name: file.name, error });
                    continue;
                };
                let chunks: Vec<StoredChunk> = chunk_text(&text, CHUNK_CHARS)
                    .into_iter()
                    .take(MAX_CHUNKS_PER_DOCUMENT)
                    .map(|text| StoredChunk { text })
                    .collect();
                if chunks.is_empty() {
                    result.errors.push(AddError { name: file.name, error: "No text found (scanned PDFs need OCR first)".into() });
                    continue;
                }
                let doc = StoredDocument {
                    id: new_id(),
                    name: file.name,
                    ext: file.ext,
                    size: file.size,
                    added_at: now_millis(),
                    enabled: true,
                    chunks,
                };
                result.added.push(info(&doc));
                if l.key.is_none() {
                    l.memory_only.insert(doc.id.clone());
                }
                l.docs.push(doc);
            }
            if result.added.is_empty() { Ok(()) } else { Self::save(l, &self.dir) }
        });
        if let Err(e) = save_error {
            eprintln!("[documents] Could not save the index: {e}");
            result.errors.push(AddError { name: "Added until you quit Ghost AI".into(), error: e });
        }
        result
    }

    /// Drops a document and its text from the index file. If the file can't be
    /// rewritten the text is still on disk, so the document stays listed and
    /// the error is returned.
    pub fn remove(&self, id: &str) -> Result<Vec<DocumentInfo>, String> {
        self.with(|l| {
            if let Some(at) = l.docs.iter().position(|d| d.id == id) {
                let doc = l.docs.remove(at);
                if l.memory_only.remove(id) {
                    l.tokens.remove(id);
                    return Ok(l.docs.iter().map(info).collect()); // it never reached the disk
                }
                if let Err(e) = Self::save(l, &self.dir) {
                    l.docs.insert(at, doc);
                    return Err(e);
                }
                l.tokens.remove(id);
            }
            Ok(l.docs.iter().map(info).collect())
        })
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Vec<DocumentInfo> {
        self.with(|l| {
            if let Some(doc) = l.docs.iter_mut().find(|d| d.id == id) {
                doc.enabled = enabled;
                if let Err(e) = Self::save(l, &self.dir) {
                    eprintln!("[documents] Could not save the index: {e}");
                }
            }
            l.docs.iter().map(info).collect()
        })
    }

    /// Excerpts of the enabled documents for `query`: all of them when they
    /// fit `max_tokens`, else the best ranked
    pub fn search(&self, query: &str, k: usize, max_tokens: usize) -> Vec<RetrievedChunk> {
        self.with(|l| {
            let enabled: Vec<&StoredDocument> = l.docs.iter().filter(|d| d.enabled).collect();
            if enabled.is_empty() {
                return Vec::new();
            }
            let total: usize = enabled.iter().flat_map(|d| d.chunks.iter().map(|c| chunk_tokens(&d.name, &c.text))).sum();
            if max_tokens > 0 && total <= max_tokens {
                return enabled
                    .iter()
                    .flat_map(|d| d.chunks.iter().map(|c| RetrievedChunk { doc_name: d.name.clone(), text: c.text.clone(), score: 1.0 }))
                    .collect();
            }
            if query.trim().is_empty() {
                return Vec::new();
            }
            for d in &enabled {
                l.tokens.entry(d.id.clone()).or_insert_with(|| d.chunks.iter().map(|c| tokenize(&c.text)).collect());
            }
            let indexed: Vec<(&str, &str, &[String])> = enabled
                .iter()
                .flat_map(|d| {
                    let tokens = &l.tokens[&d.id];
                    d.chunks.iter().zip(tokens).map(|(c, t)| (d.name.as_str(), c.text.as_str(), t.as_slice()))
                })
                .collect();
            rank_chunks(query, &indexed, k)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_keep_paragraphs_together_and_split_long_ones() {
        assert_eq!(chunk_text("First paragraph.\n\nSecond one.\n\n\nThird.", 40), vec!["First paragraph. Second one. Third."]);
        let para: Vec<String> = (0..30).map(|i| format!("Sentence number {i} is here.")).collect();
        let chunks = chunk_text(&para.join(" "), 120);
        assert!(chunks.len() > 5);
        assert!(chunks.iter().all(|c| c.chars().count() <= 120));
        assert_eq!(chunk_text(&"x".repeat(250), 100), vec!["x".repeat(100), "x".repeat(100), "x".repeat(50)]);
        assert_eq!(chunk_text("  a\r\n  b  \n\n   \n\n", CHUNK_CHARS), vec!["a b"]);
        assert!(chunk_text("   ", CHUNK_CHARS).is_empty());
    }

    #[test]
    fn headings_split_sections_and_prefix_excerpts() {
        let chunks = chunk_text("# Experience\nPython at Acme.\n\n## Education ##\nUSP, 2015.\n#hashtag line", CHUNK_CHARS);
        assert_eq!(chunks, vec!["Experience: Python at Acme.", "Education: USP, 2015. #hashtag line"]);
    }

    #[test]
    fn a_huge_heading_is_text_and_is_not_repeated_in_every_excerpt() {
        // Before the limit: 100 KB of title x 2,000 paragraphs = 200 MB from a 180 KB file
        let body = "forty characters of ordinary body text..\n\n".repeat(2000);
        let text = format!("# {}\n{body}", "word ".repeat(20_000));
        let chunks = chunk_text(&text, CHUNK_CHARS);
        assert!(chunks.iter().map(String::len).sum::<usize>() <= text.len());
        assert!(chunks.iter().all(|c| c.chars().count() <= CHUNK_CHARS));
        assert!(chunks[0].contains("word word")); // still searchable

        // The limit itself, in characters (not bytes)
        let title = "é".repeat(MAX_HEADING_CHARS);
        assert_eq!(chunk_text(&format!("# {title}\nText"), CHUNK_CHARS), vec![format!("{title}: Text")]);
        assert_eq!(chunk_text(&format!("# {title}é\nText"), CHUNK_CHARS), vec![format!("# {title}é Text")]);
    }

    #[test]
    fn tokenize_drops_stopwords_accents_and_plurals() {
        assert_eq!(tokenize("The candidate has experiência em Python e React"), vec!["candidate", "experiencia", "python", "react"]);
        assert_eq!(tokenize("public holidays, two laptops, projetos"), vec!["public", "holiday", "two", "laptop", "projeto"]);
        assert_eq!(tokenize("business class"), vec!["business", "class"]);
    }

    #[test]
    fn bm25_scores_matching_documents_higher() {
        let docs = vec![tokenize("Python and React developer"), tokenize("Project manager, budget planning"), tokenize("Python Python data pipelines")];
        let scores = bm25_scores(&tokenize("python pipelines"), &docs);
        assert_eq!(scores[1], 0.0);
        assert!(scores[2] > scores[0]);
        assert_eq!(bm25_scores(&[], &docs), vec![0.0; 3]);
    }

    #[test]
    fn ranking_skips_unrelated_and_duplicate_chunks() {
        let texts = ["Python developer at Acme", "Python developer at Acme", "Budget planning", "Python and Rust pipelines"];
        let tokens: Vec<Vec<String>> = texts.iter().map(|t| tokenize(t)).collect();
        let chunks: Vec<(&str, &str, &[String])> = texts.iter().zip(&tokens).map(|(t, k)| ("cv.md", *t, k.as_slice())).collect();
        let ranked = rank_chunks("python", &chunks, 6);
        assert_eq!(ranked.len(), 2);
        assert!(ranked.iter().all(|c| c.text.contains("Python")));
        assert_eq!(ranked[0].score, 1.0);
        assert!(rank_chunks("weather", &chunks, 6).is_empty());
    }

    #[test]
    fn store_adds_searches_and_persists() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = DocumentStore::new(dir.clone(), test_key);
        let file = |name: &str, text: Option<&str>| docs::ReadFile {
            name: name.into(),
            ext: "md".into(),
            size: 10,
            text: text.map(str::to_string),
            error: text.is_none().then(|| "Unsupported".to_string()),
        };
        let long = (0..40).map(|i| format!("Paragraph {i} about budgets and planning.\n\n")).collect::<String>();
        let res = store.add(vec![
            file("cv.md", Some("# Skills\nPython and Rust.")),
            file("agenda.md", Some(&long)),
            file("photo.png", None),
            file("empty.md", Some("  ")),
        ]);
        assert_eq!(res.added.len(), 2);
        assert_eq!(res.errors.len(), 2);
        assert!(res.errors[1].error.contains("No text"));

        // Everything fits: all excerpts, no ranking
        assert_eq!(store.search("", 6, 100_000).len(), 1 + res.added[1].chunk_count);
        // Too big: ranked by the query
        let hits = store.search("rust skills", 6, 10);
        assert_eq!(hits[0].doc_name, "cv.md");

        let cv = res.added[0].id.clone();
        assert!(!store.set_enabled(&cv, false)[0].enabled);
        assert!(store.search("rust", 6, 10).is_empty());

        // A new store reads the saved index (old fields like embeddings are ignored)
        let on_disk = std::fs::read_to_string(dir.join("index.json")).unwrap();
        assert!(!on_disk.contains("Python") && !on_disk.contains("budgets"), "the index must be encrypted");
        let reopened = DocumentStore::new(dir.clone(), test_key);
        assert_eq!(reopened.list().len(), 2);
        assert_eq!(reopened.remove(&cv).unwrap().len(), 1);
        assert!(reopened.has_enabled());
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn test_key() -> Option<[u8; 32]> {
        Some([9; 32])
    }

    fn file(name: &str, text: &str) -> docs::ReadFile {
        docs::ReadFile { name: name.into(), ext: "md".into(), size: 1, text: Some(text.into()), error: None }
    }

    #[test]
    fn old_plain_index_with_embeddings_loads_and_is_encrypted_at_once() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-old-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("index.json"),
            r#"{"version":1,"docs":[{"id":"a","name":"cv.md","ext":"md","size":3,"addedAt":1.5e12,"enabled":true,"embeddingModel":"nomic-embed-text","chunks":[{"text":"Rust","embedding":[0.1,0.2]}]}]}"#,
        )
        .unwrap();
        let store = DocumentStore::new(dir.clone(), test_key);
        assert_eq!(store.list()[0].chunk_count, 1);
        assert_eq!(store.search("rust", 6, 0)[0].text, "Rust");
        // Encrypted on load, with no change from the user
        assert!(!std::fs::read_to_string(dir.join("index.json")).unwrap().contains("Rust"));
        assert_eq!(DocumentStore::new(dir.clone(), test_key).search("rust", 6, 0)[0].text, "Rust");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_document_still_on_disk_is_not_reported_as_removed() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-remove-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = DocumentStore::new(dir.clone(), test_key);
        let id = store.add(vec![file("cv.md", "Rust"), file("notes.md", "Budget")]).added[0].id.clone();
        // A folder where the new index is written first: the save fails (for root too)
        std::fs::create_dir(dir.join("index.json.tmp")).unwrap();
        assert!(store.remove(&id).is_err());
        let names: Vec<String> = store.list().into_iter().map(|d| d.name).collect();
        assert_eq!(names, ["cv.md", "notes.md"]);

        std::fs::remove_dir(dir.join("index.json.tmp")).unwrap();
        assert_eq!(store.remove(&id).unwrap().len(), 1); // trying again works
        assert_eq!(DocumentStore::new(dir.clone(), test_key).list().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn without_a_key_documents_stay_in_memory_and_never_reach_the_disk() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-nokey-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let store = DocumentStore::new(dir.clone(), || None);
        let res = store.add(vec![file("cv.md", "Rust")]);
        // Usable now, and the user is told it won't be kept
        assert_eq!(res.added.len(), 1);
        assert!(res.errors[0].error.contains("aren't saved"));
        assert_eq!(store.search("rust", 6, 0)[0].text, "Rust");
        store.set_enabled(&res.added[0].id, false);
        assert!(!dir.exists());
        assert!(store.remove(&res.added[0].id).unwrap().is_empty());
        assert!(!dir.exists());
    }

    #[test]
    fn without_a_key_a_plain_index_is_left_as_it_is() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-plain-nokey-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let old = r#"{"version":2,"docs":[{"id":"a","name":"cv.md","ext":"md","size":3,"addedAt":1,"enabled":true,"chunks":[{"text":"Rust"}]}]}"#;
        std::fs::write(dir.join("index.json"), old).unwrap();
        let store = DocumentStore::new(dir.clone(), || None);
        let added = store.add(vec![file("notes.md", "Budget")]).added[0].id.clone();
        assert_eq!(store.list().len(), 2);
        // Its text is still in the file, so it can't be reported as removed
        assert!(store.remove("a").is_err());
        assert_eq!(store.remove(&added).unwrap().len(), 1);
        assert_eq!(std::fs::read_to_string(dir.join("index.json")).unwrap(), old);

        // One that can't be parsed isn't replaced by an empty index either
        std::fs::write(dir.join("index.json"), "{broken").unwrap();
        assert!(DocumentStore::new(dir.clone(), test_key).list().is_empty());
        assert_eq!(std::fs::read_to_string(dir.join("index.json")).unwrap(), "{broken");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_index_that_cant_be_decrypted_is_never_overwritten() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-locked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        DocumentStore::new(dir.clone(), test_key).add(vec![file("cv.md", "Rust")]);
        let before = std::fs::read(dir.join("index.json")).unwrap();

        // The key is gone (Keychain denied): nothing shows, nothing is saved
        let locked = DocumentStore::new(dir.clone(), || None);
        assert!(locked.list().is_empty());
        assert!(locked.problem().unwrap().contains("can't be unlocked"));
        let res = locked.add(vec![file("notes.md", "Budget")]);
        assert!(res.added.is_empty());
        assert!(res.errors[0].error.contains("can't be unlocked"));
        let _ = locked.remove("anything");
        assert_eq!(std::fs::read(dir.join("index.json")).unwrap(), before);

        // With the key back, the documents are all there
        assert_eq!(DocumentStore::new(dir.clone(), test_key).list().len(), 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_damaged_index_is_never_overwritten() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-damaged-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        DocumentStore::new(dir.clone(), test_key).add(vec![file("cv.md", "Rust")]);
        let path = dir.join("index.json");
        let good = std::fs::read(&path).unwrap();

        let one_bad_document = crate::vault::seal(&[9; 32], r#"{"version":2,"docs":[{"id":"a"}]}"#).unwrap();
        let other_json = br#"{"version":2,"encrypted":null}"#;
        for damaged in [&good[..good.len() / 2], one_bad_document.as_bytes(), other_json] {
            std::fs::write(&path, damaged).unwrap();
            let store = DocumentStore::new(dir.clone(), test_key);
            let res = store.add(vec![file("notes.md", "Budget")]);
            assert_eq!(std::fs::read(&path).unwrap(), damaged, "the damaged file must stay as it was");
            assert!(res.added.is_empty());
            assert!(res.errors[0].error.contains("damaged"));
            assert!(store.list().is_empty());
            assert!(store.problem().unwrap().ends_with(&path.display().to_string()));
        }

        // The file restored (a backup): everything is back
        std::fs::write(&path, &good).unwrap();
        let store = DocumentStore::new(dir.clone(), test_key);
        assert_eq!(store.list().len(), 1);
        assert_eq!(store.problem(), None);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn an_index_that_cant_be_read_is_never_overwritten() {
        let dir = std::env::temp_dir().join(format!("ghost-documents-unreadable-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // A link to itself can't be read (for root too), but a rename would replace it
        let path = dir.join("index.json");
        std::os::unix::fs::symlink(&path, &path).unwrap();
        let store = DocumentStore::new(dir.clone(), test_key);
        let res = store.add(vec![file("notes.md", "Budget")]);
        assert!(std::fs::symlink_metadata(&path).unwrap().is_symlink(), "the index must not be replaced");
        assert!(res.added.is_empty());
        assert!(res.errors[0].error.contains("can't be read"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
