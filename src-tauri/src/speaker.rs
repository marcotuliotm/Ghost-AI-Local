//! Speaker embeddings for "Speakers" mode: the same model as the Electron app
//! (`Xenova/wavlm-base-plus-sv`, ONNX, fp32), run in this process by tract
//! (pure Rust, no ONNX Runtime library). Each system-audio phrase gets an
//! L2-normalized 512-value voice fingerprint that `diarize.rs` clusters into
//! A/B/C (`SpeakerClusterer`).
//!
//! The model is compiled for a fixed 4 s input: tract can't plan this graph
//! with a symbolic length, and a fixed shape is faster anyway. Shorter phrases
//! are repeated to fill it (closer to the full-length fingerprint than zero
//! padding, measured against ONNX Runtime); longer ones use their middle 4 s.

use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

use tract_onnx::prelude::*;

/// Hugging Face repo and file, laid out like transformers.js's cache
/// (`<cache>/Xenova/wavlm-base-plus-sv/onnx/model.onnx`), so a model the
/// Electron app downloaded is reused.
pub const REPO: &str = "Xenova/wavlm-base-plus-sv";
pub const FILE: &str = "onnx/model.onnx";
pub const SIZE: u64 = 402_471_430;
/// SHA-256 of FILE (Hugging Face's LFS oid), checked after download
pub const SHA256: &str = "22a38bdd854a11db171357cb997156511697d2f2c621d1262c82ba91b873d08b";
pub const LABEL: &str = "speaker model";

/// 16 kHz samples per embedding window (4 s)
const WINDOW: usize = 64_000;
/// Below 1 s a fingerprint isn't stable (same rule as the Electron app)
pub const MIN_SAMPLES: usize = 16_000;

type Plan = Arc<TypedSimplePlan>;

pub struct SpeakerModel {
    plan: Plan,
}

/// The loaded model, shared with the capture pipeline: loading it while
/// recording applies from the next phrase.
pub type SpeakerSlot = Arc<RwLock<Option<Arc<SpeakerModel>>>>;

pub fn url() -> String {
    format!("https://huggingface.co/{REPO}/resolve/main/{FILE}")
}

/// Where this app keeps the model, inside its Whisper models folder
pub fn model_dir(whisper_dir: &Path) -> PathBuf {
    whisper_dir.join(REPO).join("onnx")
}

/// The downloaded model in any of `whisper_dirs` (exact size), if any
pub fn find(whisper_dirs: &[PathBuf]) -> Option<PathBuf> {
    whisper_dirs
        .iter()
        .map(|d| d.join(REPO).join(FILE))
        .find(|p| p.metadata().map(|m| m.len() == SIZE).unwrap_or(false))
}

impl SpeakerModel {
    pub fn load(path: &Path) -> Result<Self, String> {
        let err = |e: TractError| format!("Couldn't load the speaker model: {e}");
        let plan = tract_onnx::onnx()
            .model_for_path(path)
            .map_err(err)?
            .with_input_fact(0, f32::fact([1, WINDOW]).into())
            .map_err(err)?
            .into_optimized()
            .map_err(err)?
            .into_runnable()
            .map_err(err)?;
        Ok(Self { plan })
    }

    /// Normalized embedding of 16 kHz mono audio; None when it's under 1 s
    pub fn embed(&self, audio: &[f32]) -> Result<Option<Vec<f32>>, String> {
        let Some(window) = window(audio) else { return Ok(None) };
        let input = tract_ndarray::Array2::from_shape_vec((1, WINDOW), window).map_err(|e| e.to_string())?;
        let out = self.plan.run(tvec!(input.into_tensor().into())).map_err(|e| e.to_string())?;
        // outputs: logits, embeddings (transformers.js reads `embeddings`)
        let tensor = out.get(1).or_else(|| out.first()).ok_or("no embedding produced")?;
        let values: Vec<f32> = tensor.to_plain_array_view::<f32>().map_err(|e| e.to_string())?.iter().copied().collect();
        Ok(Some(normalize(values)))
    }
}

/// The 4 s window the model sees: the middle of a long phrase, a short one
/// repeated
fn window(audio: &[f32]) -> Option<Vec<f32>> {
    if audio.len() < MIN_SAMPLES {
        return None;
    }
    if audio.len() >= WINDOW {
        let start = (audio.len() - WINDOW) / 2;
        return Some(audio[start..start + WINDOW].to_vec());
    }
    Some(audio.iter().copied().cycle().take(WINDOW).collect())
}

/// L2-normalize, so the UI's dot product is the cosine similarity
fn normalize(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        v.iter_mut().for_each(|x| *x /= norm);
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_repeats_short_audio_and_centers_long_audio() {
        assert!(window(&vec![0.1; MIN_SAMPLES - 1]).is_none());

        let short: Vec<f32> = (0..20_000).map(|i| i as f32).collect();
        let w = window(&short).unwrap();
        assert_eq!(w.len(), WINDOW);
        assert_eq!(w[20_000], 0.0);
        assert_eq!(w[20_001], 1.0);

        let long: Vec<f32> = (0..100_000).map(|i| i as f32).collect();
        let w = window(&long).unwrap();
        assert_eq!(w.len(), WINDOW);
        assert_eq!(w[0], 18_000.0);
    }

    #[test]
    fn normalizes_to_unit_length() {
        let v = normalize(vec![3.0, 4.0]);
        assert!((v[0] - 0.6).abs() < 1e-6 && (v[1] - 0.8).abs() < 1e-6);
        assert_eq!(normalize(vec![0.0, 0.0]), vec![0.0, 0.0]);
    }

    #[test]
    fn finds_only_a_complete_download() {
        let dir = std::env::temp_dir().join(format!("ghost-speaker-{}", std::process::id()));
        let file = dir.join(REPO).join(FILE);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, b"partial").unwrap();
        assert_eq!(find(&[dir.clone()]), None);
        assert!(url().starts_with("https://huggingface.co/"));
        assert_eq!(model_dir(&dir), file.parent().unwrap());
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Real model check: `GHOST_SPEAKER_MODEL=<model.onnx> GHOST_SPEAKER_WAVS=a.wav,b.wav`
    /// (16 kHz mono, different voices) — same voice must score above the other.
    #[test]
    fn real_model_separates_voices() {
        let (Ok(model), Ok(wavs)) = (std::env::var("GHOST_SPEAKER_MODEL"), std::env::var("GHOST_SPEAKER_WAVS")) else {
            return;
        };
        let model = SpeakerModel::load(Path::new(&model)).unwrap();
        let read = |p: &str| -> Vec<f32> {
            hound::WavReader::open(p).unwrap().into_samples::<i16>().map(|s| s.unwrap() as f32 / 32768.0).collect()
        };
        let paths: Vec<&str> = wavs.split(',').collect();
        let (a, b) = (read(paths[0]), read(paths[1]));
        let ea = model.embed(&a).unwrap().unwrap();
        let ea_part = model.embed(&a[a.len() / 3..a.len() / 3 + 24_000]).unwrap().unwrap();
        let eb = model.embed(&b).unwrap().unwrap();
        let dot = |x: &[f32], y: &[f32]| x.iter().zip(y).map(|(p, q)| p * q).sum::<f32>();
        assert_eq!(ea.len(), 512);
        assert!(dot(&ea, &ea_part) > dot(&ea_part, &eb), "{} vs {}", dot(&ea, &ea_part), dot(&ea_part, &eb));
    }
}
