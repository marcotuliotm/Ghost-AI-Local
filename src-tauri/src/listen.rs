//! Audio → text pipeline: 16 kHz mono blocks per channel go through a
//! `SpeechSegmenter` each; closed segments are transcribed one at a time, in
//! spoken order, by Whisper on a dedicated thread (max 30 waiting, oldest
//! dropped). `main.rs` labels each phrase (`diarize.rs`) before the UI sees it.
//!
//! `Pipeline::feed` is called by the capture callbacks (`capture.rs`) or, in
//! the headless `listen` tool, with samples read from a file.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::Instant;

use serde::{Deserialize, Serialize};

use crate::segmenter::SpeechSegmenter;
use crate::speaker::SpeakerSlot;
use crate::whisper::{is_hallucination, Transcriber};

pub const SAMPLE_RATE: u32 = 16_000;
const MAX_QUEUED: usize = 30;
/// Same silence check the Electron app runs before Whisper
const MIN_SEGMENT_RMS: f32 = 0.002;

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
    /// Set by `discard`: nothing reaches the sink any more
    discarded: Arc<AtomicBool>,
    max_segment_seconds: f32,
}

impl Pipeline {
    /// Loads the Whisper model on the worker thread (emits Loading, then
    /// Listening or Error) and starts accepting audio right away; segments
    /// closed while loading wait in the queue. System-audio phrases also get
    /// a speaker embedding while `speaker` holds a model.
    pub fn start(model: PathBuf, language: String, max_segment_seconds: f32, speaker: SpeakerSlot, sink: EventSink) -> Arc<Self> {
        let discarded = Arc::new(AtomicBool::new(false));
        let sink: EventSink = {
            let discarded = discarded.clone();
            Arc::new(move |event| {
                if !discarded.load(Ordering::SeqCst) {
                    sink(event)
                }
            })
        };
        let queue = Arc::new(Queue { items: Mutex::new((VecDeque::new(), false)), ready: Condvar::new() });
        let pipeline = Arc::new(Self {
            channels: Mutex::new(Vec::new()),
            queue: queue.clone(),
            worker: Mutex::new(None),
            sink: sink.clone(),
            discarded,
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
        if self.discarded.load(Ordering::SeqCst) {
            return;
        }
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

    /// Stop for a recording nobody is watching any more: audio not yet
    /// transcribed is dropped and no further event is sent. Doesn't wait (the
    /// worker ends after the phrase it may be transcribing).
    pub fn discard(&self) {
        self.discarded.store(true, Ordering::SeqCst);
        self.channels.lock().unwrap().clear();
        let mut items = self.queue.items.lock().unwrap();
        items.0.clear();
        items.1 = true;
        self.queue.ready.notify_all();
    }
}

#[cfg(test)]
mod discard_tests {
    use super::*;

    /// A pipeline whose model can't be loaded, and the events it sent
    fn pipeline() -> (Arc<Pipeline>, Arc<Mutex<Vec<ListenEvent>>>) {
        let events: Arc<Mutex<Vec<ListenEvent>>> = Arc::default();
        let seen = events.clone();
        let sink: EventSink = Arc::new(move |e| seen.lock().unwrap().push(e));
        let model = PathBuf::from("/nonexistent/ggml.bin");
        (Pipeline::start(model, "english".into(), 10.0, SpeakerSlot::default(), sink), events)
    }

    #[test]
    fn discard_drops_waiting_audio_and_sends_nothing_more() {
        let (p, events) = pipeline();
        p.discard();
        let before = events.lock().unwrap().len();
        // Audio still arriving from a capture that is slow to close
        p.feed(Channel::Mic, &vec![0.5; SAMPLE_RATE as usize]);
        let worker = p.worker.lock().unwrap().take().unwrap();
        worker.join().unwrap(); // the thread ends by itself
        assert!(p.queue.items.lock().unwrap().0.is_empty());
        assert_eq!(events.lock().unwrap().len(), before);
    }

    #[test]
    fn finish_still_reports_the_end() {
        let (p, events) = pipeline();
        p.feed(Channel::Mic, &vec![0.5; SAMPLE_RATE as usize]);
        p.finish();
        let events = events.lock().unwrap();
        assert!(events.iter().any(|e| matches!(e, ListenEvent::Level { .. })));
        assert!(matches!(events.last(), Some(ListenEvent::Stopped)));
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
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
                })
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
