//! Audio → text pipeline: 16 kHz mono blocks per channel go through a
//! `SpeechSegmenter` each; closed segments are transcribed one at a time, in
//! spoken order, by Whisper on a dedicated thread (max 30 waiting, oldest
//! dropped). `main.rs` labels each phrase (`diarize.rs`) before the UI sees it.
//!
//! `Pipeline::feed` is called by the capture callbacks (`capture.rs`) or, in
//! the headless `listen` tool, with samples read from a file.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::segmenter::SpeechSegmenter;
use crate::speaker::SpeakerSlot;
use crate::whisper::{is_hallucination, HeardLanguage, Transcriber};

pub const SAMPLE_RATE: u32 = 16_000;
const MAX_QUEUED: usize = 30;
/// Same silence check the Electron app runs before Whisper
const MIN_SEGMENT_RMS: f32 = 0.002;
/// Shorter phrases say too little about their language
const LANGUAGE_CHECK_MIN_SAMPLES: usize = 3 * SAMPLE_RATE as usize;
const LANGUAGE_CHECK_MIN_PROBABILITY: f32 = 0.8;
/// Phrases in a row that must agree on another language before warning
const OTHER_LANGUAGE_PHRASES: usize = 2;
/// Phrases in the chosen language after which it is taken as right
const SAME_LANGUAGE_PHRASES: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
    /// Microphone: "You"
    Mic,
    /// System audio: the other side of the call
    System,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum ListenEvent {
    /// Whisper model loading
    Loading,
    Listening { model: String, load_ms: u128 },
    /// Input level per channel (RMS of the last block), ~10 per second
    Level { channel: Channel, rms: f32, speaking: bool },
    Segment {
        channel: Channel,
        text: String,
        /// language Whisper used (detected on "auto")
        language: String,
        audio_ms: u128,
        transcribe_ms: u128,
        /// segments waiting behind this one
        queued: usize,
        /// when the phrase ended (ms since the epoch; echo matching in Both mode)
        ended_at: u64,
        /// voice fingerprint of a system-audio phrase, once the speaker model
        /// is loaded; `diarize::Labeler` turns it into `speaker` and the UI
        /// never receives it
        #[serde(skip)]
        embedding: Option<Vec<f32>>,
        /// "You", "A", "B"…, "Other" while Speakers is on (`diarize.rs`)
        #[serde(skip_serializing_if = "Option::is_none")]
        speaker: Option<String>,
        /// a system phrase that reads as a question (Questions mode)
        #[serde(skip_serializing_if = "std::ops::Not::not")]
        question: bool,
        /// mic text shown just before that was this phrase's echo (Both mode)
        #[serde(skip_serializing_if = "Option::is_none")]
        retract: Option<String>,
    },
    /// The audio is in another language than the chosen one: Whisper then
    /// translates loosely and skips sentences. Once per recording.
    Language { detected: String },
    /// A segment was dropped (queue full) or filtered
    Skipped { channel: Channel, reason: String },
    Error { message: String },
    Stopped,
}

pub type EventSink = Arc<dyn Fn(ListenEvent) + Send + Sync>;

struct Queue {
    items: Mutex<(VecDeque<(Channel, Vec<f32>, u64)>, bool)>, // (segments + end time, finished)
    ready: Condvar,
}

struct ChannelState {
    segmenter: SpeechSegmenter,
    level_sum: f32,
    level_n: usize,
}

pub struct Pipeline {
    channels: Mutex<Vec<(Channel, ChannelState)>>,
    queue: Arc<Queue>,
    worker: Mutex<Option<JoinHandle<()>>>,
    sink: EventSink,
    max_segment_seconds: f32,
}

impl Pipeline {
    /// Loads the Whisper model on the worker thread (emits Loading, then
    /// Listening or Error) and starts accepting audio right away; segments
    /// closed while loading wait in the queue. System-audio phrases also get
    /// a speaker embedding while `speaker` holds a model.
    pub fn start(model: PathBuf, language: String, max_segment_seconds: f32, speaker: SpeakerSlot, sink: EventSink) -> Arc<Self> {
        let queue = Arc::new(Queue { items: Mutex::new((VecDeque::new(), false)), ready: Condvar::new() });
        let pipeline = Arc::new(Self {
            channels: Mutex::new(Vec::new()),
            queue: queue.clone(),
            worker: Mutex::new(None),
            sink: sink.clone(),
            max_segment_seconds,
        });
        let worker = std::thread::Builder::new()
            .name("whisper".into())
            .spawn(move || transcribe_loop(model, language, queue, speaker, sink))
            .expect("spawn whisper thread");
        *pipeline.worker.lock().unwrap() = Some(worker);
        pipeline
    }

    /// 16 kHz mono samples from one channel
    pub fn feed(&self, channel: Channel, samples: &[f32]) {
        let mut channels = self.channels.lock().unwrap();
        if !channels.iter().any(|(c, _)| *c == channel) {
            channels.push((
                channel,
                ChannelState {
                    segmenter: SpeechSegmenter::new(SAMPLE_RATE, self.max_segment_seconds),
                    level_sum: 0.0,
                    level_n: 0,
                },
            ));
        }
        let state = &mut channels.iter_mut().find(|(c, _)| *c == channel).unwrap().1;
        let closed = state.segmenter.push(samples);

        state.level_sum += samples.iter().map(|x| x * x).sum::<f32>();
        state.level_n += samples.len();
        if state.level_n >= (SAMPLE_RATE / 10) as usize {
            let rms = (state.level_sum / state.level_n as f32).sqrt();
            let speaking = state.segmenter.is_speaking();
            state.level_sum = 0.0;
            state.level_n = 0;
            (self.sink)(ListenEvent::Level { channel, rms, speaking });
        }
        drop(channels);
        for seg in closed {
            self.enqueue(channel, seg);
        }
    }

    fn enqueue(&self, channel: Channel, segment: Vec<f32>) {
        let mut items = self.queue.items.lock().unwrap();
        if items.0.len() >= MAX_QUEUED {
            if let Some((c, _, _)) = items.0.pop_front() {
                (self.sink)(ListenEvent::Skipped { channel: c, reason: "transcription falling behind".into() });
            }
        }
        items.0.push_back((channel, segment, now_ms()));
        self.queue.ready.notify_one();
    }

    /// Stop: close the open segments, let Whisper finish the queue, then
    /// emit Stopped. Blocks until done.
    pub fn finish(&self) {
        let flushed: Vec<(Channel, Vec<f32>)> = {
            let mut channels = self.channels.lock().unwrap();
            channels.iter_mut().filter_map(|(c, s)| s.segmenter.flush().map(|seg| (*c, seg))).collect()
        };
        for (c, seg) in flushed {
            self.enqueue(c, seg);
        }
        {
            let mut items = self.queue.items.lock().unwrap();
            items.1 = true;
            self.queue.ready.notify_all();
        }
        if let Some(worker) = self.worker.lock().unwrap().take() {
            let _ = worker.join();
        }
        (self.sink)(ListenEvent::Stopped);
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Compares the language heard in the first phrases of a recording with the one
/// the user chose. It costs an encoder run per phrase, so it stops as soon as
/// either is clear.
#[derive(Default)]
struct LanguageCheck {
    done: bool,
    same: usize,
    other: Option<(String, usize)>,
}

impl LanguageCheck {
    /// Nothing to compare with on "auto"
    fn new(language: &str) -> Self {
        Self { done: language == "auto", ..Self::default() }
    }

    fn wants(&self, audio: &[f32]) -> bool {
        !self.done && audio.len() >= LANGUAGE_CHECK_MIN_SAMPLES
    }

    /// The other language, once it is clear. `used`: code Whisper was told.
    fn heard(&mut self, used: &str, heard: &HeardLanguage) -> Option<String> {
        if heard.probability < LANGUAGE_CHECK_MIN_PROBABILITY {
            return None;
        }
        if heard.code == used {
            self.other = None;
            self.same += 1;
            self.done = self.same >= SAME_LANGUAGE_PHRASES;
            return None;
        }
        let count = match &self.other {
            Some((name, n)) if *name == heard.name => n + 1,
            _ => 1,
        };
        self.other = Some((heard.name.clone(), count));
        self.done = count >= OTHER_LANGUAGE_PHRASES;
        self.done.then(|| heard.name.clone())
    }
}

fn transcribe_loop(model: PathBuf, language: String, queue: Arc<Queue>, speaker: SpeakerSlot, sink: EventSink) {
    sink(ListenEvent::Loading);
    let started = Instant::now();
    let mut transcriber = match Transcriber::load(&model) {
        Ok(t) => t,
        Err(message) => {
            sink(ListenEvent::Error { message });
            // drain so `finish` can return
            let mut items = queue.items.lock().unwrap();
            while !items.1 {
                items.0.clear();
                items = queue.ready.wait(items).unwrap();
            }
            return;
        }
    };
    let mut language_check = LanguageCheck::new(&language);
    sink(ListenEvent::Listening { model: transcriber.file.clone(), load_ms: started.elapsed().as_millis() });

    loop {
        let (next, queued) = {
            let mut items = queue.items.lock().unwrap();
            loop {
                if let Some(item) = items.0.pop_front() {
                    break (Some(item), items.0.len());
                }
                if items.1 {
                    break (None, 0);
                }
                items = queue.ready.wait(items).unwrap();
            }
        };
        let Some((channel, audio, ended_at)) = next else { return };

        let rms = (audio.iter().map(|x| x * x).sum::<f32>() / audio.len().max(1) as f32).sqrt();
        if rms < MIN_SEGMENT_RMS {
            sink(ListenEvent::Skipped { channel, reason: "silence".into() });
            continue;
        }
        let t = Instant::now();
        match transcriber.transcribe(&audio, &language) {
            Ok((text, _)) if is_hallucination(&text) => {
                sink(ListenEvent::Skipped { channel, reason: format!("filtered: {text:?}") })
            }
            Ok((text, lang)) => {
                let transcribe_ms = t.elapsed().as_millis();
                let used = lang.clone();
                let embedding = if channel == Channel::System { embed(&speaker, &audio, &sink) } else { None };
                sink(ListenEvent::Segment {
                    channel,
                    text,
                    language: lang,
                    audio_ms: (audio.len() as u128 * 1000) / SAMPLE_RATE as u128,
                    transcribe_ms,
                    queued,
                    ended_at,
                    embedding,
                    speaker: None,
                    question: false,
                    retract: None,
                });
                if language_check.wants(&audio) {
                    let heard = transcriber.heard_language();
                    if let Some(detected) = heard.and_then(|h| language_check.heard(&used, &h)) {
                        sink(ListenEvent::Language { detected });
                    }
                }
            }
            Err(message) => sink(ListenEvent::Error { message }),
        }
    }
}

/// Speaker embedding of a phrase; None without a loaded model, under 1 s, or
/// on failure (the UI then labels it "Other", as in the Electron app)
fn embed(speaker: &SpeakerSlot, audio: &[f32], sink: &EventSink) -> Option<Vec<f32>> {
    let model = speaker.read().unwrap().clone()?;
    match model.embed(audio) {
        Ok(e) => e,
        Err(message) => {
            sink(ListenEvent::Skipped { channel: Channel::System, reason: format!("speaker embedding failed: {message}") });
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heard(code: &str, name: &str, probability: f32) -> HeardLanguage {
        HeardLanguage { code: code.into(), name: name.into(), probability }
    }

    #[test]
    fn warns_once_two_phrases_agree_on_another_language() {
        let long = vec![0.0; LANGUAGE_CHECK_MIN_SAMPLES];
        let mut c = LanguageCheck::new("english");
        assert!(!c.wants(&long[1..]));
        assert!(c.wants(&long));
        assert_eq!(c.heard("en", &heard("pt", "portuguese", 0.95)), None);
        assert_eq!(c.heard("en", &heard("pt", "portuguese", 0.5)), None);
        assert_eq!(c.heard("en", &heard("pt", "portuguese", 0.9)), Some("portuguese".into()));
        assert!(!c.wants(&long));
    }

    #[test]
    fn stays_quiet_when_the_language_is_right_or_unclear() {
        let long = vec![0.0; LANGUAGE_CHECK_MIN_SAMPLES];
        assert!(!LanguageCheck::new("auto").wants(&long));
        let mut c = LanguageCheck::new("english");
        for h in [heard("pt", "portuguese", 0.9), heard("es", "spanish", 0.9), heard("en", "english", 0.9)] {
            assert_eq!(c.heard("en", &h), None);
        }
        assert_eq!(c.heard("en", &heard("es", "spanish", 0.9)), None);
        for _ in 0..2 {
            assert_eq!(c.heard("en", &heard("en", "english", 0.99)), None);
        }
        assert!(!c.wants(&long));
    }
}
