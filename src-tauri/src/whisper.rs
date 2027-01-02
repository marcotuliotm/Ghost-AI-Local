//! Speech-to-text with whisper.cpp compiled into the app (see build.rs: it
//! shares llama.cpp's ggml), replacing the Electron app's transformers.js
//! pipeline. Models are ggml files from huggingface.co (ggerganov/whisper.cpp),
//! downloaded on demand.

use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};

use serde::Serialize;

extern "C" {
    fn ghost_whisper_set_quiet(quiet: bool);
    fn ghost_whisper_init(path: *const c_char, use_gpu: bool) -> *mut c_void;
    fn ghost_whisper_transcribe(
        ctx: *mut c_void,
        samples: *const f32,
        n_samples: c_int,
        language: *const c_char,
        english_only: bool,
        n_threads: c_int,
    ) -> c_int;
    fn ghost_whisper_n_segments(ctx: *mut c_void) -> c_int;
    fn ghost_whisper_segment_text(ctx: *mut c_void, i: c_int) -> *const c_char;
    fn ghost_whisper_language(ctx: *mut c_void) -> *const c_char;
    fn ghost_whisper_detect_language(ctx: *mut c_void, n_threads: c_int, code: *mut *const c_char, prob: *mut f32) -> *const c_char;
    fn ghost_whisper_free(ctx: *mut c_void);
}

pub const WHISPER_REPO: &str = "ggerganov/whisper.cpp";
pub const DEFAULT_WHISPER: &str = "ggml-base.bin";

#[derive(Debug, Clone, Serialize)]
pub struct WhisperModel {
    /// The id the UI uses (`src/lib/whisper.ts` WHISPER_MODELS)
    pub id: &'static str,
    pub file: &'static str,
    pub label: &'static str,
    pub size: u64,
    /// SHA-256 (Hugging Face's LFS oid), checked after download
    pub sha256: &'static str,
    /// `.en` models: English only, no language token
    pub english_only: bool,
}

const fn m(id: &'static str, file: &'static str, label: &'static str, size: u64, sha256: &'static str, english_only: bool) -> WhisperModel {
    WhisperModel { id, file, label, size, sha256, english_only }
}

pub const WHISPER_CATALOG: &[WhisperModel] = &[
    m("onnx-community/whisper-tiny", "ggml-tiny.bin", "Tiny (multilingual)", 77_691_713, "be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21", false),
    m("onnx-community/whisper-tiny.en", "ggml-tiny.en.bin", "Tiny (English)", 77_704_715, "921e4cf8686fdd993dcd081a5da5b6c365bfde1162e72b08d75ac75289920b1f", true),
    m("onnx-community/whisper-base", "ggml-base.bin", "Base (multilingual)", 147_951_465, "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe", false),
    m("onnx-community/whisper-base.en", "ggml-base.en.bin", "Base (English)", 147_964_211, "a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002", true),
    m("onnx-community/whisper-small", "ggml-small.bin", "Small (multilingual)", 487_601_967, "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b", false),
    m("onnx-community/whisper-small.en", "ggml-small.en.bin", "Small (English)", 487_614_201, "c6138d6d58ecc8322097e0f987c32f1be8bb0a18532a3f88f734d1bbf9c41e5d", true),
];

/// By the UI's id or by file name
pub fn find(id_or_file: &str) -> Option<&'static WhisperModel> {
    WHISPER_CATALOG.iter().find(|m| m.id == id_or_file || m.file == id_or_file)
}

pub fn catalog_entry(file: &str) -> Option<&'static WhisperModel> {
    find(file)
}

pub fn url(model: &WhisperModel) -> String {
    format!("https://huggingface.co/{WHISPER_REPO}/resolve/main/{}", model.file)
}

/// Same filter as the Electron app (`isHallucination`): what Whisper tends to
/// "hear" in silence or noise.
pub fn is_hallucination(text: &str) -> bool {
    let t = text.trim();
    if t.chars().count() < 3 || t.chars().all(|c| c == '.') {
        return true;
    }
    let lower = t.trim_end_matches('.').to_lowercase();
    matches!(
        lower.as_str(),
        "you" | "the" | "thank you" | "thanks for watching" | "bye" | "okay" | "uh" | "um"
    ) || lower.starts_with('[') && lower.ends_with(']') // [BLANK_AUDIO], [Music]
        || lower.starts_with('(') && lower.ends_with(')') // (silence)
}

#[derive(Debug, Clone)]
pub struct HeardLanguage {
    /// "pt"
    pub code: String,
    /// "portuguese" (a TRANSCRIPTION_LANGUAGES id when the UI offers it)
    pub name: String,
    /// 0-1
    pub probability: f32,
}

/// A loaded Whisper model. Used from one thread at a time (the pipeline's
/// transcription thread owns it).
pub struct Transcriber {
    ctx: *mut c_void,
    pub file: String,
    english_only: bool,
}

// The context is only touched through &mut self / by its owning thread.
unsafe impl Send for Transcriber {}

impl Transcriber {
    pub fn load(path: &Path) -> Result<Self, String> {
        let file = path.file_name().map(|f| f.to_string_lossy().to_string()).unwrap_or_default();
        let english_only = file.contains(".en.");
        let c_path = CString::new(path.to_str().ok_or("Model path is not valid UTF-8")?).map_err(|e| e.to_string())?;
        unsafe { ghost_whisper_set_quiet(std::env::var_os("GHOST_LLAMA_LOGS").is_none()) };
        let ctx = unsafe { ghost_whisper_init(c_path.as_ptr(), true) };
        if ctx.is_null() {
            return Err(format!("Could not load Whisper model {file}"));
        }
        Ok(Self { ctx, file, english_only })
    }

    /// Transcribe 16 kHz mono audio. `language` is a code ("en") or a name
    /// ("english", "portuguese" — what the UI stores) or "auto"; `.en` models
    /// ignore it. Returns the text and the language used.
    pub fn transcribe(&mut self, audio: &[f32], language: &str) -> Result<(String, String), String> {
        // Whisper needs ≥ 1 s of audio; pad short phrases with silence
        let padded;
        let audio = if audio.len() < 17_600 {
            padded = [audio, &vec![0.0; 17_600 - audio.len()][..]].concat();
            &padded[..]
        } else {
            audio
        };
        let lang = CString::new(language).map_err(|e| e.to_string())?;
        let rc = unsafe {
            ghost_whisper_transcribe(self.ctx, audio.as_ptr(), audio.len() as c_int, lang.as_ptr(), self.english_only, threads())
        };
        if rc != 0 {
            return Err(format!("Transcription failed (whisper error {rc})"));
        }
        let mut text = String::new();
        unsafe {
            for i in 0..ghost_whisper_n_segments(self.ctx) {
                let p = ghost_whisper_segment_text(self.ctx, i);
                if !p.is_null() {
                    text.push_str(&CStr::from_ptr(p).to_string_lossy());
                }
            }
        }
        let used = unsafe {
            let p = ghost_whisper_language(self.ctx);
            if p.is_null() { String::new() } else { CStr::from_ptr(p).to_string_lossy().to_string() }
        };
        Ok((text.trim().to_string(), used))
    }

    /// The language spoken in the audio just transcribed, even when it was
    /// transcribed as another one. None for `.en` models (they can't tell).
    pub fn heard_language(&mut self) -> Option<HeardLanguage> {
        if self.english_only {
            return None;
        }
        let mut code = std::ptr::null();
        let mut probability = 0.0;
        unsafe {
            let name = ghost_whisper_detect_language(self.ctx, threads(), &mut code, &mut probability);
            if name.is_null() || code.is_null() {
                return None;
            }
            Some(HeardLanguage {
                code: CStr::from_ptr(code).to_string_lossy().to_string(),
                name: CStr::from_ptr(name).to_string_lossy().to_string(),
                probability,
            })
        }
    }
}

impl Drop for Transcriber {
    fn drop(&mut self) {
        unsafe { ghost_whisper_free(self.ctx) };
    }
}

fn threads() -> c_int {
    std::thread::available_parallelism().map(|n| n.get().clamp(1, 8) as c_int).unwrap_or(4)
}

/// Downsample/convert to 16 kHz mono (linear interpolation; inputs are
/// 16/44.1/48 kHz from CoreAudio, ScreenCaptureKit or a WAV file).
pub fn resample_to_16k(input: &[f32], from_rate: u32) -> Vec<f32> {
    if from_rate == 16_000 || input.is_empty() {
        return input.to_vec();
    }
    let ratio = from_rate as f64 / 16_000.0;
    let out_len = (input.len() as f64 / ratio).floor() as usize;
    (0..out_len)
        .map(|i| {
            let pos = i as f64 * ratio;
            let idx = pos as usize;
            let frac = (pos - idx as f64) as f32;
            let a = input[idx];
            let b = *input.get(idx + 1).unwrap_or(&a);
            a + (b - a) * frac
        })
        .collect()
}

/// Folder for Whisper models inside the app's data folder
pub fn models_dir(app_data: &Path) -> PathBuf {
    app_data.join("whisper-models")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_silence_hallucinations() {
        for t in ["you", "Thank you.", "...", " ", "[BLANK_AUDIO]", "(silence)", "ok"] {
            assert!(is_hallucination(t), "{t}");
        }
        assert!(!is_hallucination("Can you share your screen?"));
    }

    #[test]
    fn resamples_48k_to_16k() {
        let input: Vec<f32> = (0..48_000).map(|i| i as f32).collect();
        let out = resample_to_16k(&input, 48_000);
        assert_eq!(out.len(), 16_000);
        assert_eq!(out[1], 3.0);
    }

    #[test]
    fn catalog_urls_point_at_huggingface() {
        for m in WHISPER_CATALOG {
            assert!(url(m).starts_with("https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-"));
            assert_eq!(m.english_only, m.file.contains(".en."));
            assert_eq!(m.english_only, m.id.ends_with(".en"));
            assert_eq!(find(m.id).unwrap().file, m.file);
        }
    }
}
