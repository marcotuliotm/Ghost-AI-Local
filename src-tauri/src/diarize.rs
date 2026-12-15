//! What happens to a transcribed phrase before the UI sees it: who said it
//! (Speakers mode), whether it's the mic's echo of the call (Both mode) and
//! whether it's a question (Questions mode).
//!
//! - **Speakers**: the mic is "You"; system-audio phrases carry a voice
//!   embedding (`speaker.rs`) clustered online into A, B, C… by cosine
//!   similarity (`SpeakerClusterer`). No embedding (model not ready) → "Other".
//! - **Echo**: without headphones the mic hears the speakers, so the same words
//!   arrive on both channels. A mic phrase that repeats a recent system phrase
//!   is dropped; a mic phrase transcribed *before* its system twin is retracted
//!   when the twin arrives (`retract` on the system phrase).
//! - **Questions**: `is_question` (EN/PT/ES heuristic) on system phrases; the
//!   UI decides whether to answer (cooldown, Auto).

use std::collections::VecDeque;
use std::sync::Mutex;

use unicode_normalization::UnicodeNormalization;

use crate::listen::Channel;

/// Default cosine-similarity threshold (wavlm-base-plus-sv was tuned around
/// 0.86); `settings.speakerThreshold` overrides it live.
pub const DEFAULT_SPEAKER_THRESHOLD: f32 = 0.85;
/// Mic and system phrases of the same speech close within a few seconds
pub const ECHO_WINDOW_MS: u64 = 8000;
/// Share of the shorter phrase's words found in the other one
pub const ECHO_SIMILARITY: f32 = 0.6;
/// Below this many words a match is too likely to be chance ("yes", "okay")
const ECHO_MIN_WORDS: usize = 3;
const QUESTION_MIN_WORDS: usize = 3;

fn dot(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

fn normalized(v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    let norm = if norm > 0.0 { norm } else { 1.0 };
    v.into_iter().map(|x| x / norm).collect()
}

struct Centroid {
    label: String,
    centroid: Vec<f32>,
    count: usize,
}

/// Assigns A, B, C… to L2-normalized voice embeddings: each joins the most
/// similar known speaker when at least `threshold` similar (its centroid
/// becomes the running mean, re-normalized), otherwise it starts a new one.
#[derive(Default)]
pub struct SpeakerClusterer {
    centroids: Vec<Centroid>,
    /// Letters are never reused, even after a merge removed one
    next_index: u32,
}

fn letter(i: u32) -> String {
    char::from_u32(65 + i).map(String::from).unwrap_or_else(|| format!("S{i}"))
}

impl SpeakerClusterer {
    pub fn assign(&mut self, embedding: Option<&[f32]>, threshold: f32) -> String {
        let Some(e) = embedding else { return "Other".into() };
        let best = self
            .centroids
            .iter_mut()
            .map(|c| (dot(e, &c.centroid), c))
            .max_by(|a, b| a.0.total_cmp(&b.0));
        if let Some((sim, c)) = best {
            if sim >= threshold {
                let n = c.count as f32;
                let merged = c.centroid.iter().zip(e).map(|(v, x)| (v * n + x) / (n + 1.0)).collect();
                c.centroid = normalized(merged);
                c.count += 1;
                return c.label.clone();
            }
        }
        let label = letter(self.next_index);
        self.next_index += 1;
        self.centroids.push(Centroid { label: label.clone(), centroid: e.to_vec(), count: 1 });
        label
    }

    /// The user says `from` and `to` are one person: fold `from`'s voice into
    /// `to` (count-weighted mean), so their next phrases get `to`
    pub fn merge(&mut self, from: &str, to: &str) {
        let (Some(si), Some(di)) =
            (self.centroids.iter().position(|c| c.label == from), self.centroids.iter().position(|c| c.label == to))
        else {
            return;
        };
        if si == di {
            return;
        }
        let src = self.centroids.remove(si);
        let dst = &mut self.centroids[if di > si { di - 1 } else { di }];
        let total = (src.count + dst.count) as f32;
        let merged = dst
            .centroid
            .iter()
            .enumerate()
            .map(|(j, v)| (v * dst.count as f32 + src.centroid.get(j).copied().unwrap_or(0.0) * src.count as f32) / total)
            .collect();
        dst.centroid = normalized(merged);
        dst.count += src.count;
    }

    pub fn speaker_count(&self) -> usize {
        self.centroids.len()
    }
}

/// Lower case without accents or punctuation, split into words
pub fn normalize_words(text: &str) -> Vec<String> {
    let folded: String = text
        .to_lowercase()
        .nfd()
        .filter(|c| !('\u{0300}'..='\u{036f}').contains(c))
        .map(|c| if c.is_alphanumeric() || c.is_whitespace() { c } else { ' ' })
        .collect();
    folded.split_whitespace().map(str::to_string).collect()
}

/// Overlap coefficient of the two word sets, |A ∩ B| / min(|A|, |B|): an echo
/// is often only part of the original, so containment matters most
pub fn text_similarity(a: &str, b: &str) -> f32 {
    use std::collections::HashSet;
    let wa: HashSet<String> = normalize_words(a).into_iter().collect();
    let wb: HashSet<String> = normalize_words(b).into_iter().collect();
    if wa.is_empty() || wb.is_empty() {
        return 0.0;
    }
    let shared = wa.iter().filter(|w| wb.contains(*w)).count();
    shared as f32 / wa.len().min(wb.len()) as f32
}

pub fn is_echo(mic_text: &str, system_text: &str) -> bool {
    normalize_words(mic_text).len().min(normalize_words(system_text).len()) >= ECHO_MIN_WORDS
        && text_similarity(mic_text, system_text) >= ECHO_SIMILARITY
}

/// Recent phrases per channel (by when their audio ended)
#[derive(Default)]
pub struct EchoFilter {
    recent: VecDeque<(Channel, String, u64)>,
}

impl EchoFilter {
    fn prune(&mut self, now: u64) {
        self.recent.retain(|(_, _, at)| now.abs_diff(*at) <= ECHO_WINDOW_MS);
    }

    /// The recent phrase on `channel` that `text` duplicates, if any
    pub fn find(&mut self, channel: Channel, text: &str, at: u64) -> Option<String> {
        self.prune(at);
        self.recent
            .iter()
            .find(|(c, t, _)| {
                *c == channel && if channel == Channel::Mic { is_echo(t, text) } else { is_echo(text, t) }
            })
            .map(|(_, t, _)| t.clone())
    }

    pub fn record(&mut self, channel: Channel, text: &str, at: u64) {
        self.prune(at);
        self.recent.push_back((channel, text.to_string(), at));
    }

    pub fn forget(&mut self, channel: Channel, text: &str) {
        self.recent.retain(|(c, t, _)| !(*c == channel && t == text));
    }
}

// Opening words that make a sentence a question, compared without accents and
// in lower case. "porque"/"que" are left out: they open statements too.
const INTERROGATIVE_OPENINGS: &[&str] = &[
    // English
    "what", "why", "how", "when", "where", "who", "whom", "whose", "which", "can you", "could you", "would you",
    "will you", "do you", "did you", "have you", "are you", "is it", "is there", "are there", "should we",
    "shall we", "do we",
    // Portuguese
    "o que", "por que", "como", "quando", "onde", "quem", "qual", "quais", "quanto", "quantos", "quantas",
    "voce pode", "voce poderia", "voces podem", "sera que",
    // Spanish
    "cuando", "donde", "quien", "cual", "cuales", "cuanto", "puedes", "podrias", "puede usted",
];

/// The last sentence of a phrase (a phrase can hold several)
pub fn last_sentence(text: &str) -> &str {
    let text = text.trim();
    let mut start = 0;
    let mut prev_end = false;
    for (i, c) in text.char_indices() {
        if prev_end && c.is_whitespace() {
            start = i;
        }
        prev_end = matches!(c, '.' | '!' | '?') || (prev_end && c.is_whitespace());
    }
    text[start..].trim_start()
}

/// The last sentence ends with "?", or opens with an interrogative and has a
/// few words. Statements with "how" or "what" in the middle don't count.
pub fn is_question(text: &str) -> bool {
    let sentence = last_sentence(text);
    if sentence.is_empty() {
        return false;
    }
    let words = sentence.split_whitespace().count();
    if sentence.ends_with('?') {
        return words >= 2;
    }
    if words < QUESTION_MIN_WORDS || sentence.ends_with(['.', '!']) {
        return false;
    }
    let start: String =
        sentence.to_lowercase().nfd().filter(|c| !('\u{0300}'..='\u{036f}').contains(c) && !matches!(c, '¿' | '¡')).collect();
    let start = start.trim();
    INTERROGATIVE_OPENINGS.iter().any(|o| start == *o || start.starts_with(&format!("{o} ")))
}

/// A phrase as the UI should show it, or None to drop it (mic echo)
#[derive(Debug, Clone, PartialEq)]
pub struct Labeled {
    /// "You", "A", "B"…, "Other"; None while Speakers is off
    pub speaker: Option<String>,
    /// System phrase that reads as a question
    pub question: bool,
    /// Mic text shown just before that turned out to be this phrase's echo
    pub retract: Option<String>,
}

#[derive(Default)]
struct LabelerState {
    speakers: bool,
    threshold: Option<f32>,
    both: bool,
    clusterer: SpeakerClusterer,
    echo: EchoFilter,
    last_mic: Option<String>,
}

/// The state above for one transcript, shared by the capture pipeline (which
/// labels phrases) and the UI's commands (Speakers on/off, threshold, merge,
/// a new transcript)
#[derive(Default)]
pub struct Labeler(Mutex<LabelerState>);

impl Labeler {
    fn state(&self) -> std::sync::MutexGuard<'_, LabelerState> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// A new transcript: speakers, echo memory and the last mic phrase are
    /// forgotten. `both`: mic and system are captured together.
    pub fn reset(&self, both: bool) {
        let mut s = self.state();
        s.clusterer = SpeakerClusterer::default();
        s.echo = EchoFilter::default();
        s.last_mic = None;
        s.both = both;
    }

    /// The UI cleared the transcript: same as `reset`, same capture
    pub fn clear(&self) {
        let both = self.state().both;
        self.reset(both);
    }

    pub fn set_speakers(&self, enabled: bool, threshold: Option<f32>) {
        let mut s = self.state();
        s.speakers = enabled;
        s.threshold = threshold.filter(|t| t.is_finite());
    }

    pub fn merge(&self, from: &str, to: &str) {
        self.state().clusterer.merge(from, to);
    }

    pub fn label(&self, channel: Channel, text: &str, ended_at: u64, embedding: Option<&[f32]>) -> Option<Labeled> {
        let mut s = self.state();
        let mut retract = None;
        if s.both {
            match channel {
                Channel::Mic => {
                    if s.echo.find(Channel::System, text, ended_at).is_some() {
                        return None;
                    }
                }
                Channel::System => {
                    if let Some(mic) = s.echo.find(Channel::Mic, text, ended_at) {
                        if s.last_mic.as_deref() == Some(mic.as_str()) {
                            s.echo.forget(Channel::Mic, &mic);
                            s.last_mic = None;
                            retract = Some(mic);
                        }
                    }
                }
            }
            s.echo.record(channel, text, ended_at);
        }
        let speaker = match (s.speakers, channel) {
            (false, _) => None,
            (true, Channel::Mic) => Some("You".to_string()),
            (true, Channel::System) => {
                let threshold = s.threshold.unwrap_or(DEFAULT_SPEAKER_THRESHOLD);
                Some(s.clusterer.assign(embedding, threshold))
            }
        };
        s.last_mic = (channel == Channel::Mic).then(|| text.to_string());
        Some(Labeled { speaker, question: channel == Channel::System && is_question(text), retract })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clusters_similar_voices_and_starts_new_speakers() {
        let mut c = SpeakerClusterer::default();
        assert_eq!(c.assign(Some(&[1.0, 0.0]), 0.85), "A");
        assert_eq!(c.assign(Some(&[0.99, 0.14]), 0.85), "A");
        assert_eq!(c.assign(Some(&[0.0, 1.0]), 0.85), "B");
        assert_eq!(c.assign(None, 0.85), "Other");
        assert_eq!(c.speaker_count(), 2);
    }

    #[test]
    fn threshold_decides_how_many_speakers() {
        let mut strict = SpeakerClusterer::default();
        strict.assign(Some(&[1.0, 0.0]), 0.95);
        assert_eq!(strict.assign(Some(&[0.9, 0.436]), 0.95), "B");
        let mut loose = SpeakerClusterer::default();
        loose.assign(Some(&[1.0, 0.0]), 0.5);
        assert_eq!(loose.assign(Some(&[0.9, 0.436]), 0.5), "A");
    }

    #[test]
    fn merges_speakers_and_never_reuses_letters() {
        let mut c = SpeakerClusterer::default();
        c.assign(Some(&[1.0, 0.0]), 0.85);
        c.assign(Some(&[0.0, 1.0]), 0.85);
        c.merge("B", "A");
        assert_eq!(c.speaker_count(), 1);
        // B's voice now goes to A
        assert_eq!(c.assign(Some(&[0.0, 1.0]), 0.6), "A");
        assert_eq!(c.assign(Some(&[-1.0, 0.0]), 0.85), "C");
        c.merge("A", "missing");
        c.merge("A", "A");
        assert_eq!(c.speaker_count(), 2);
    }

    #[test]
    fn echo_ignores_case_accents_and_short_phrases() {
        assert_eq!(normalize_words("Olá, Mundo!"), ["ola", "mundo"]);
        assert!(is_echo("we should ship on", "We should ship on Friday, right?"));
        assert!(!is_echo("yes ok", "yes ok"));
        assert!(!is_echo("completely different words here", "we should ship on friday"));
        assert!((text_similarity("a b c d", "a b x y") - 0.5).abs() < 1e-6);
    }

    #[test]
    fn echo_filter_remembers_recent_phrases_per_channel() {
        let mut f = EchoFilter::default();
        f.record(Channel::System, "we should ship the release on friday", 1000);
        assert!(f.find(Channel::System, "ship the release on friday", 3000).is_some());
        assert!(f.find(Channel::System, "ship the release on friday", 20_000).is_none());
        f.record(Channel::Mic, "hello there my friend", 30_000);
        f.forget(Channel::Mic, "hello there my friend");
        assert!(f.find(Channel::Mic, "hello there my friend", 30_001).is_none());
    }

    #[test]
    fn detects_questions_in_three_languages() {
        assert!(is_question("Can you tell me about yourself?"));
        assert!(is_question("Ok. What would you do differently"));
        assert!(is_question("O que você faria diferente"));
        assert!(is_question("¿Cuándo empezamos el proyecto"));
        assert!(!is_question("I know how it works."));
        assert!(!is_question("Porque o sistema caiu ontem"));
        assert!(!is_question("Why?"));
        assert!(!is_question("what now"));
        assert!(!is_question(""));
        assert_eq!(last_sentence("First one. Second one?"), "Second one?");
    }

    #[test]
    fn labeler_labels_drops_echo_and_retracts() {
        let l = Labeler::default();
        l.reset(true);
        // Speakers off: no labels
        let first = l.label(Channel::System, "we should ship the release on friday", 1000, None).unwrap();
        assert_eq!(first, Labeled { speaker: None, question: false, retract: None });
        // The mic heard the speakers: dropped
        assert!(l.label(Channel::Mic, "we should ship the release on friday", 1500, None).is_none());
        // Mic first, then its system twin: the mic text is retracted
        l.label(Channel::Mic, "can you send the report today", 5000, None).unwrap();
        let twin = l.label(Channel::System, "Can you send the report today?", 5200, None).unwrap();
        assert_eq!(twin.retract.as_deref(), Some("can you send the report today"));
        assert!(twin.question);
        // Speakers on
        l.set_speakers(true, Some(0.85));
        assert_eq!(l.label(Channel::Mic, "hi", 9000, None).unwrap().speaker.as_deref(), Some("You"));
        assert_eq!(l.label(Channel::System, "hello", 9100, Some(&[1.0, 0.0])).unwrap().speaker.as_deref(), Some("A"));
        assert_eq!(l.label(Channel::System, "hey", 9200, Some(&[0.0, 1.0])).unwrap().speaker.as_deref(), Some("B"));
        l.merge("B", "A");
        // The merged voice sits between both: a looser threshold finds it
        l.set_speakers(true, Some(0.6));
        assert_eq!(l.label(Channel::System, "again", 9300, Some(&[0.0, 1.0])).unwrap().speaker.as_deref(), Some("A"));
        l.reset(false);
        assert_eq!(l.label(Channel::System, "new call", 9400, Some(&[0.0, 1.0])).unwrap().speaker.as_deref(), Some("A"));
        // Not Both: mic phrases are never dropped
        assert!(l.label(Channel::Mic, "new call", 9500, None).is_some());
    }
}
