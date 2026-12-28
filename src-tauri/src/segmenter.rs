//! Energy-based voice-activity segmenter (first written in TypeScript for the
//! Electron app, which this replaced).
//!
//! Audio is fed in arbitrary-sized blocks and analysed in 20 ms frames. A frame
//! is speech when its RMS is well above the noise floor: the quietest stretch
//! of the last few seconds. Speech always dips between words, so the floor
//! follows the background (fan, music under a newscast) and never the voice;
//! an average would climb during long speech and drop the rest of it. A segment
//! opens on speech (with a short pre-roll so word onsets aren't clipped) and
//! closes after ~700 ms of silence, or at the maximum length — then it is cut
//! at the quietest frame of the last second and the rest carries over.

use std::collections::VecDeque;

const MIN_RMS: f32 = 0.002;
const START_FACTOR: f32 = 2.0;
const CONTINUE_FACTOR: f32 = 1.5;
/// The noise floor is the lowest level (over `LEVEL_MS`) heard in `FLOOR_MS`
const LEVEL_MS: u32 = 100;
const FLOOR_MS: u32 = 5000;

pub struct SpeechSegmenter {
    frame_size: usize,
    frame_ms: u32,
    pause_frames: usize,
    min_speech_frames: usize,
    pre_roll_frames: usize,
    max_frames: usize,

    level_frames: usize,
    floor_frames: usize,

    /// RMS of the last `level_frames` frames
    recent_rms: VecDeque<f32>,
    /// Their averages over the last `floor_frames` frames
    levels: VecDeque<f32>,
    pending: Vec<f32>,
    pre_roll: Vec<Vec<f32>>,
    frames: Vec<Vec<f32>>,
    frame_rms: Vec<f32>,
    speech_frames: usize,
    silent_run: usize,
    in_segment: bool,
}

impl SpeechSegmenter {
    pub fn new(sample_rate: u32, max_segment_seconds: f32) -> Self {
        let frame_ms = 20;
        let frame_size = ((sample_rate as usize * frame_ms as usize) / 1000).max(1);
        let frames_for = |ms: u32| (ms as f32 / frame_ms as f32).ceil() as usize;
        let mut s = Self {
            frame_size,
            frame_ms,
            pause_frames: frames_for(700),
            min_speech_frames: frames_for(250),
            pre_roll_frames: frames_for(200),
            max_frames: 0,
            level_frames: frames_for(LEVEL_MS),
            floor_frames: frames_for(FLOOR_MS),
            recent_rms: VecDeque::new(),
            levels: VecDeque::new(),
            pending: Vec::new(),
            pre_roll: Vec::new(),
            frames: Vec::new(),
            frame_rms: Vec::new(),
            speech_frames: 0,
            silent_run: 0,
            in_segment: false,
        };
        s.set_max_segment_seconds(max_segment_seconds);
        s
    }

    /// Applies from the next frame on.
    pub fn set_max_segment_seconds(&mut self, seconds: f32) {
        let frames = (seconds * 1000.0 / self.frame_ms as f32).round() as usize;
        self.max_frames = frames.max(self.pause_frames + 1);
    }

    pub fn is_speaking(&self) -> bool {
        self.in_segment
    }

    /// Feed audio; returns the segments that closed during this block.
    pub fn push(&mut self, samples: &[f32]) -> Vec<Vec<f32>> {
        let mut out = Vec::new();
        self.pending.extend_from_slice(samples);
        let mut i = 0;
        while i + self.frame_size <= self.pending.len() {
            let frame = self.pending[i..i + self.frame_size].to_vec();
            if let Some(seg) = self.process_frame(frame) {
                out.push(seg);
            }
            i += self.frame_size;
        }
        self.pending.drain(..i);
        out
    }

    /// Close the open segment (Stop). `None` if it held too little speech.
    pub fn flush(&mut self) -> Option<Vec<f32>> {
        if !self.pending.is_empty() && self.in_segment {
            let rest = std::mem::take(&mut self.pending);
            self.frames.push(rest);
            self.frame_rms.push(0.0);
        }
        self.pending.clear();
        if !self.in_segment {
            return None;
        }
        let n = self.frames.len();
        self.close(n, true)
    }

    /// 0 until `FLOOR_MS` were heard: a recording can start mid-sentence, when
    /// the only level known is the voice itself
    fn noise_floor(&self) -> f32 {
        if self.levels.len() < self.floor_frames {
            return 0.0;
        }
        self.levels.iter().copied().reduce(f32::min).unwrap_or(0.0)
    }

    fn track_level(&mut self, rms: f32) {
        self.recent_rms.push_back(rms);
        if self.recent_rms.len() > self.level_frames {
            self.recent_rms.pop_front();
        }
        if self.recent_rms.len() < self.level_frames {
            return;
        }
        self.levels.push_back(self.recent_rms.iter().sum::<f32>() / self.level_frames as f32);
        if self.levels.len() > self.floor_frames {
            self.levels.pop_front();
        }
    }

    fn process_frame(&mut self, frame: Vec<f32>) -> Option<Vec<f32>> {
        let rms = (frame.iter().map(|x| x * x).sum::<f32>() / frame.len() as f32).sqrt();
        let factor = if self.in_segment { CONTINUE_FACTOR } else { START_FACTOR };
        let is_speech = rms > MIN_RMS.max(self.noise_floor() * factor);
        self.track_level(rms);

        if !self.in_segment {
            if !is_speech {
                self.pre_roll.push(frame);
                if self.pre_roll.len() > self.pre_roll_frames {
                    self.pre_roll.remove(0);
                }
                return None;
            }
            self.in_segment = true;
            self.frames = std::mem::take(&mut self.pre_roll);
            self.frame_rms = vec![0.0; self.frames.len()];
            self.speech_frames = 0;
            self.silent_run = 0;
        }

        self.frames.push(frame);
        self.frame_rms.push(rms);
        if is_speech {
            self.speech_frames += 1;
            self.silent_run = 0;
        } else {
            self.silent_run += 1;
        }

        if self.silent_run >= self.pause_frames {
            let keep = self.frames.len() - self.silent_run + self.silent_run.min(self.pre_roll_frames);
            return self.close(keep, true);
        }
        if self.frames.len() >= self.max_frames {
            return self.force_cut();
        }
        None
    }

    fn force_cut(&mut self) -> Option<Vec<f32>> {
        let window = (self.frames.len() - 1).min((1000 / self.frame_ms) as usize);
        let mut cut = self.frames.len();
        let mut quietest = f32::INFINITY;
        for k in self.frames.len() - window..self.frames.len() {
            if self.frame_rms[k] < quietest {
                quietest = self.frame_rms[k];
                cut = k + 1;
            }
        }
        let carry_frames = self.frames.split_off(cut);
        let carry_rms = self.frame_rms.split_off(cut);
        let seg = self.close(cut, false);
        self.in_segment = true;
        self.frames = carry_frames;
        let threshold = MIN_RMS.max(self.noise_floor() * CONTINUE_FACTOR);
        self.speech_frames = carry_rms.iter().filter(|r| **r > threshold).count();
        self.frame_rms = carry_rms;
        self.silent_run = 0;
        seg
    }

    fn close(&mut self, keep_frames: usize, reset: bool) -> Option<Vec<f32>> {
        let keep = keep_frames.min(self.frames.len());
        let out: Vec<f32> = self.frames[..keep].iter().flatten().copied().collect();
        let enough = self.speech_frames >= self.min_speech_frames;
        if reset {
            self.in_segment = false;
            // the end of the pause is the next phrase's pre-roll
            let tail = self.frames.split_off(keep);
            self.pre_roll = tail[tail.len().saturating_sub(self.pre_roll_frames)..].to_vec();
            self.frames.clear();
            self.frame_rms.clear();
            self.speech_frames = 0;
            self.silent_run = 0;
        }
        (enough && !out.is_empty()).then_some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SR: u32 = 16_000;

    fn tone(ms: u32, amp: f32) -> Vec<f32> {
        let n = (SR * ms / 1000) as usize;
        (0..n).map(|i| amp * (i as f32 * 0.07).sin()).collect()
    }

    fn silence(ms: u32) -> Vec<f32> {
        vec![0.0; (SR * ms / 1000) as usize]
    }

    #[test]
    fn closes_a_phrase_on_a_pause() {
        let mut s = SpeechSegmenter::new(SR, 10.0);
        let mut audio = silence(500);
        audio.extend(tone(1500, 0.2));
        audio.extend(silence(1000));
        let segs = s.push(&audio);
        assert_eq!(segs.len(), 1);
        let secs = segs[0].len() as f32 / SR as f32;
        // speech + 200 ms pre-roll + ≤ 200 ms trailing silence
        assert!((1.5..=2.0).contains(&secs), "{secs}");
        assert!(!s.is_speaking());
    }

    #[test]
    fn drops_clicks_and_silence() {
        let mut s = SpeechSegmenter::new(SR, 10.0);
        let mut audio = silence(500);
        audio.extend(tone(100, 0.3));
        audio.extend(silence(1500));
        assert!(s.push(&audio).is_empty());
        assert!(s.flush().is_none());
    }

    #[test]
    fn cuts_long_speech_at_the_max_length() {
        let mut s = SpeechSegmenter::new(SR, 3.0);
        let segs = s.push(&talk(7, 0.2, 0.0));
        assert_eq!(segs.len(), 2);
        for seg in &segs {
            assert!(seg.len() as f32 / SR as f32 <= 3.01);
        }
        // the remainder comes out on Stop
        assert!(s.flush().is_some());
    }

    /// Words of ~400 ms with short dips between them (no phrase pause), over a
    /// steady background; `amp`/`bed` are peak amplitudes
    fn talk(seconds: u32, amp: f32, bed: f32) -> Vec<f32> {
        (0..SR * seconds)
            .map(|i| {
                let voice = if i % (SR / 2) < SR * 2 / 5 { amp * (i as f32 * 0.07).sin() } else { 0.0 };
                voice + bed * (i as f32 * 0.11).sin()
            })
            .collect()
    }

    fn kept_seconds(audio: &[f32]) -> f32 {
        let mut s = SpeechSegmenter::new(SR, 10.0);
        let mut n: usize = s.push(audio).iter().map(Vec::len).sum();
        n += s.flush().map_or(0, |seg| seg.len());
        n as f32 / SR as f32
    }

    #[test]
    fn keeps_long_speech_whole_over_a_background() {
        for bed in [0.0, 0.02, 0.08] {
            let kept = kept_seconds(&talk(60, 0.2, bed));
            assert!(kept > 58.0, "bed {bed}: kept {kept} s of 60");
        }
    }

    #[test]
    fn keeps_quiet_words_after_loud_ones() {
        let mut audio = talk(20, 0.3, 0.005);
        audio.extend(talk(20, 0.05, 0.005));
        let kept = kept_seconds(&audio);
        assert!(kept > 38.0, "kept {kept} s of 40");
    }

    #[test]
    fn keeps_a_recording_that_starts_mid_sentence() {
        let kept = kept_seconds(&talk(4, 0.2, 0.02));
        assert!(kept > 3.8, "kept {kept} s of 4");
    }

    #[test]
    fn a_steady_background_alone_is_not_speech() {
        let mut s = SpeechSegmenter::new(SR, 10.0);
        // it opens a phrase at first (nothing to compare with yet), then stops
        s.push(&talk(7, 0.0, 0.05));
        assert!(!s.is_speaking());
        assert!(s.push(&talk(30, 0.0, 0.05)).is_empty());
        assert!(!s.is_speaking());
    }

    #[test]
    fn feeds_in_odd_block_sizes() {
        let mut s = SpeechSegmenter::new(SR, 10.0);
        let mut audio = tone(1200, 0.2);
        audio.extend(silence(900));
        let mut segs = Vec::new();
        for chunk in audio.chunks(1234) {
            segs.extend(s.push(chunk));
        }
        assert_eq!(segs.len(), 1);
    }
}
