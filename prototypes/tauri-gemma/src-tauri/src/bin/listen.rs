//! Headless speech-to-text check (same pipeline as the app's Listen panel):
//!
//!   cargo run --release --bin listen -- --live system --seconds 60
//!   cargo run --release --bin listen -- --live both --lang pt
//!   cargo run --release --bin listen -- --file meeting.wav [--gemma model.gguf]
//!
//! --whisper  a WHISPER_CATALOG file name (downloaded on first use) or a path
//!            (default ggml-base.bin)
//! --lang     en, pt, es, … or auto (default en)
//! --gemma    also load a Gemma 4 GGUF in the same process and ask it for a
//!            reply to the transcript (whisper.cpp + llama.cpp side by side)

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use ghost_gemma::capture::{Capture, Source};
use ghost_gemma::engine::{rss_mb, ChatRequest, Engine, Event, DEFAULT_CONTEXT};
use ghost_gemma::gemma::Message;
use ghost_gemma::listen::{Channel, ListenEvent, Pipeline, SAMPLE_RATE};
use ghost_gemma::models::download_file;
use ghost_gemma::whisper::{self, catalog_entry, resample_to_16k, DEFAULT_WHISPER};

fn arg(name: &str) -> Option<String> {
    let args: Vec<String> = std::env::args().collect();
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn app_data() -> PathBuf {
    dirs::data_dir().unwrap_or_else(std::env::temp_dir).join("com.ghost-ai.gemma-prototype")
}

fn whisper_model(name: &str) -> Result<PathBuf, String> {
    let path = PathBuf::from(name);
    if path.is_file() {
        return Ok(path);
    }
    let entry = catalog_entry(name).ok_or(format!("{name}: not a file or a known Whisper model"))?;
    let dir = whisper::models_dir(&app_data());
    eprintln!("Whisper model {} → {}", entry.file, dir.display());
    download_file(&whisper::url(entry), entry.file, entry.size, &dir, &AtomicBool::new(false), |d, t| {
        eprint!("\r  {:.0}%", d as f64 * 100.0 / t as f64)
    })
    .inspect(|_| eprintln!())
}

fn read_wav(path: &str) -> Result<Vec<f32>, String> {
    let mut reader = hound::WavReader::open(path).map_err(|e| e.to_string())?;
    let spec = reader.spec();
    let samples: Vec<f32> = match spec.sample_format {
        hound::SampleFormat::Float => reader.samples::<f32>().map(|s| s.unwrap_or(0.0)).collect(),
        hound::SampleFormat::Int => {
            let max = (1i64 << (spec.bits_per_sample - 1)) as f32;
            reader.samples::<i32>().map(|s| s.unwrap_or(0) as f32 / max).collect()
        }
    };
    let ch = spec.channels as usize;
    let mono: Vec<f32> = samples.chunks(ch).map(|f| f.iter().sum::<f32>() / ch as f32).collect();
    Ok(resample_to_16k(&mono, spec.sample_rate))
}

fn label(c: Channel) -> &'static str {
    match c {
        Channel::Mic => "You",
        Channel::System => "Other",
    }
}

fn main() -> Result<(), String> {
    let model = whisper_model(&arg("--whisper").unwrap_or_else(|| DEFAULT_WHISPER.into()))?;
    let language = arg("--lang").unwrap_or_else(|| "en".into());
    let max_segment: f32 = arg("--max-segment").and_then(|s| s.parse().ok()).unwrap_or(10.0);

    let transcript: Arc<Mutex<Vec<String>>> = Arc::default();
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let t = transcript.clone();
    let sink: ghost_gemma::listen::EventSink = Arc::new(move |e: ListenEvent| match e {
        ListenEvent::Loading => eprintln!("Loading Whisper…"),
        ListenEvent::Listening { model, load_ms } => eprintln!("Whisper {model} ready in {load_ms} ms"),
        ListenEvent::Segment { channel, text, language, audio_ms, transcribe_ms, queued } => {
            println!(
                "{}: {text}    [{language}, {:.1}s audio, {transcribe_ms} ms, {:.0}x real time{}]",
                label(channel),
                audio_ms as f64 / 1000.0,
                audio_ms as f64 / transcribe_ms.max(1) as f64,
                if queued > 0 { format!(", {queued} queued") } else { String::new() }
            );
            t.lock().unwrap().push(format!("{}: {text}", label(channel)));
        }
        ListenEvent::Skipped { channel, reason } => eprintln!("  ({} segment skipped: {reason})", label(channel)),
        ListenEvent::Error { message } => eprintln!("Error: {message}"),
        ListenEvent::Level { .. } => {}
        ListenEvent::Stopped => {
            let _ = done_tx.send(());
        }
    });
    let pipeline = Pipeline::start(model, language, max_segment, sink);
    let started = Instant::now();

    if let Some(file) = arg("--file") {
        let audio = read_wav(&file)?;
        eprintln!("{file}: {:.1}s of audio", audio.len() as f64 / SAMPLE_RATE as f64);
        for block in audio.chunks(1600) {
            pipeline.feed(Channel::System, block);
        }
    } else {
        let source = match arg("--live").as_deref() {
            Some("mic") => Source::Mic,
            Some("both") => Source::Both,
            Some("system") | None => Source::System,
            Some(other) => return Err(format!("--live {other}: use mic, system or both")),
        };
        let seconds: u64 = arg("--seconds").and_then(|s| s.parse().ok()).unwrap_or(60);
        let p = pipeline.clone();
        let capture = Capture::start(
            source,
            Arc::new(move |channel, samples| p.feed(channel, &samples)),
            Arc::new(|e| eprintln!("Capture: {e}")),
        )?;
        eprintln!("Listening ({source:?}) for {seconds}s — play a video or talk. Ctrl+C to quit.");
        std::thread::sleep(Duration::from_secs(seconds));
        capture.stop();
    }
    pipeline.finish();
    let _ = done_rx.recv_timeout(Duration::from_secs(5));
    eprintln!(
        "Done in {:.1}s, memory {} MB",
        started.elapsed().as_secs_f64(),
        rss_mb().map(|m| m.to_string()).unwrap_or("?".into())
    );

    if let Some(gguf) = arg("--gemma") {
        let text = transcript.lock().unwrap().join("\n");
        let engine = Engine::start(Duration::from_secs(60));
        let (tx, rx) = mpsc::channel();
        engine.chat(ChatRequest {
            model_path: PathBuf::from(gguf),
            n_ctx: DEFAULT_CONTEXT,
            messages: vec![
                Message { role: "system".into(), content: "You help the user during a conversation. Be brief.".into() },
                Message {
                    role: "user".into(),
                    content: format!("Transcript:\n{text}\n\nSuggest a short reply I could give."),
                },
            ],
            think: false,
            cancel: Arc::new(AtomicBool::new(false)),
            on_event: Box::new(move |e| {
                let _ = tx.send(e);
            }),
        })?;
        eprintln!("\nGemma (same process):");
        loop {
            match rx.recv().map_err(|e| e.to_string())? {
                Event::Content { text } => print!("{text}"),
                Event::Done { stats } => {
                    println!();
                    eprintln!("[{} tokens, memory {:?} MB]", stats.generated_tokens, stats.rss_mb);
                    break;
                }
                Event::Error { message } => return Err(message),
                _ => {}
            }
        }
    }
    Ok(())
}
