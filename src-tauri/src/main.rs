// Ghost AI on Tauri. The React UI (src/) talks to this process through the
// commands below; `src/platform/tauri.ts` turns them into `window.ghostAPI`,
// the same interface the Electron preload exposes.
//
// In this process: Gemma 4 (llama.cpp), Whisper (whisper.cpp) and the audio
// capture (ScreenCaptureKit / CoreAudio), sessions and documents. The only
// network access is model downloads the user asks for (models.rs). No Node,
// no Chromium, no local server.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

mod desktop;

use ghost_ai::capture::{Capture, Source};
use ghost_ai::diarize::Labeler;
use ghost_ai::engine::{rss_mb, ChatRequest, Engine, Event, DEFAULT_CONTEXT, IDLE_UNLOAD};
use ghost_ai::gemma::Message;
use ghost_ai::listen::{ListenEvent, Pipeline};
use ghost_ai::models::{self, CATALOG};
use ghost_ai::sessions::SessionStore;
use ghost_ai::settings;
use ghost_ai::vault::{self, Vault};
use ghost_ai::whisper;
use ghost_ai::docs;
use ghost_ai::documents::{self, DocumentStore};
use ghost_ai::speaker;
use ghost_ai::legacy;
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::DialogExt;

struct AppState {
    data_dir: PathBuf,
    engine: Engine,
    started: Instant,
    /// Stop flags of streaming replies (built-in engine), by request id
    streams: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// Built-in model downloads in progress: id → (cancel, downloaded, total)
    downloads: Mutex<HashMap<String, (Arc<AtomicBool>, u64, u64)>>,
    /// Whisper model the UI selected (UI id), once downloaded
    whisper: Mutex<WhisperState>,
    /// The running capture (None for a moment while it restarts) and its pipeline
    listening: Mutex<Option<(Option<Capture>, Arc<Pipeline>)>>,
    /// Session history over its encrypted files, created on the first sessions
    /// call (it reads the Keychain)
    sessions: OnceLock<SessionStore>,
    /// Speaker model (Speakers mode), shared with the capture pipeline
    speaker: ghost_ai::speaker::SpeakerSlot,
    /// Speakers, echo and questions for the transcript being recorded
    labeler: Arc<Labeler>,
    /// The user's documents for retrieval (encrypted index, loaded on first use)
    documents: DocumentStore,
    /// idle | loading | ready | error, and the error
    speaker_status: Mutex<(&'static str, Option<String>)>,
}

#[derive(Default)]
struct WhisperState {
    model: Option<String>,
    status: &'static str, // idle | loading | ready | error
    error: Option<String>,
}

impl AppState {
    fn model_dirs(&self) -> Vec<PathBuf> {
        models::model_dirs(&self.data_dir.join("llm-models"))
    }
    fn sessions(&self) -> &SessionStore {
        self.sessions.get_or_init(|| {
            SessionStore::new(Vault::new(self.data_dir.join("sessions"), vault::system_key()))
                .with_legacy(electron_data_dirs(), imported_list(self))
        })
    }
    fn whisper_dir(&self) -> PathBuf {
        whisper::models_dir(&self.data_dir)
    }
}

/// Folders of the Electron app's data (to import its settings once)
fn electron_data_dirs() -> Vec<PathBuf> {
    dirs::config_dir().map(|c| vec![c.join("Ghost AI"), c.join("ghost-ai")]).unwrap_or_default()
}

// --- settings ---

#[tauri::command]
fn settings_load(state: State<'_, AppState>) -> Value {
    // First run on Tauri: start from the Electron app's settings, if any
    let older: Vec<PathBuf> = electron_data_dirs().into_iter().map(|d| d.join("settings.json")).collect();
    let loaded = settings::load(&state.data_dir, &older);
    json!({ "settings": loaded.settings, "damaged": loaded.damaged })
}

/// Written mode 0600 in a 0700 folder; refuses non-objects and anything over 1 MB (settings.rs)
#[tauri::command]
fn settings_save(state: State<'_, AppState>, settings: Value) -> Value {
    match settings::save(&state.data_dir, &settings) {
        Ok(()) => json!({ "success": true }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

// --- streaming replies ---

/// Stop a streaming reply of the built-in engine
#[tauri::command]
fn stream_abort(state: State<'_, AppState>, request_id: String) -> bool {
    match state.streams.lock().unwrap().get(&request_id) {
        Some(flag) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    }
}

// --- built-in engine (Gemma 4, in this process) ---

fn iso8601(t: SystemTime) -> String {
    let secs = t.duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // civil-from-days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", rem / 3600, rem % 3600 / 60, rem % 60)
}

#[tauri::command]
fn builtin_list(state: State<'_, AppState>) -> Value {
    let dirs = state.model_dirs();
    let installed: Vec<Value> = models::installed(&dirs)
        .into_iter()
        .map(|m| {
            let modified = models::resolve(&dirs, &m.file)
                .and_then(|p| p.metadata().ok())
                .and_then(|md| md.modified().ok())
                .map(iso8601)
                .unwrap_or_default();
            let vision = CATALOG.iter().any(|c| c.file == m.file).then(|| models::vision_for(&dirs, &m.file).is_some());
            json!({ "fileName": m.file, "size": m.size, "modifiedAt": modified, "vision": vision })
        })
        .collect();
    let downloads: Vec<Value> = state
        .downloads
        .lock()
        .unwrap()
        .iter()
        .map(|(id, (_, d, t))| json!({ "id": id, "downloaded": d, "total": t }))
        .collect();
    json!({ "installed": installed, "downloads": downloads, "imageSupport": true })
}

/// Resolves when the download ends; progress arrives as `llamacpp-progress`
#[tauri::command]
async fn builtin_download(app: AppHandle, id: String) -> Value {
    let Some(model) = CATALOG.iter().find(|m| m.id == id).cloned() else {
        return json!({ "success": false, "error": "Unknown model" });
    };
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let state = app.state::<AppState>();
        let mut downloads = state.downloads.lock().unwrap();
        if downloads.contains_key(&id) {
            return json!({ "success": false, "error": "Already downloading" });
        }
        downloads.insert(id.clone(), (cancel.clone(), 0, model.size));
    }
    let dir = app.state::<AppState>().data_dir.join("llm-models");
    let dirs = app.state::<AppState>().model_dirs();
    let a = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        models::download(&model, &dir, &dirs, &cancel, |downloaded, total| {
            if let Some(entry) = a.state::<AppState>().downloads.lock().unwrap().get_mut(model.id) {
                entry.1 = downloaded;
                entry.2 = total;
            }
            let _ = a.emit("llamacpp-progress", json!({ "id": model.id, "downloaded": downloaded, "total": total }));
        })
        .map(|_| model.file.to_string())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    app.state::<AppState>().downloads.lock().unwrap().remove(&id);
    match result {
        Ok(file) => json!({ "success": true, "fileName": file }),
        Err(e) => json!({ "success": false, "canceled": e == "Download canceled", "error": e }),
    }
}

#[tauri::command]
fn builtin_cancel(state: State<'_, AppState>, id: String) -> Value {
    let canceled = match state.downloads.lock().unwrap().get(&id) {
        Some((flag, _, _)) => {
            flag.store(true, Ordering::Relaxed);
            true
        }
        None => false,
    };
    json!({ "canceled": canceled })
}

#[tauri::command]
fn builtin_delete(state: State<'_, AppState>, file_name: String) -> Value {
    match models::resolve(&state.model_dirs(), &file_name) {
        Some(path) => match std::fs::remove_file(path) {
            Ok(()) => json!({ "success": true }),
            Err(e) => json!({ "success": false, "error": e.to_string() }),
        },
        None => json!({ "success": false, "error": "That model isn't downloaded" }),
    }
}

#[derive(Deserialize)]
struct ChatMessageIn {
    role: String,
    content: String,
    /// Images: base64 PNG/JPEG (a data: URL prefix is tolerated)
    #[serde(default)]
    images: Vec<String>,
}

const MAX_IMAGE_BYTES: usize = 32 * 1024 * 1024;

fn messages_in(messages: Vec<ChatMessageIn>) -> Result<Vec<Message>, String> {
    use base64::Engine as _;
    messages
        .into_iter()
        .map(|m| {
            let images = m
                .images
                .iter()
                .map(|img| {
                    let b64 = img.split_once(";base64,").map_or(img.as_str(), |(_, data)| data);
                    let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|_| "Unreadable image".to_string())?;
                    if bytes.len() > MAX_IMAGE_BYTES {
                        return Err("Image too large".to_string());
                    }
                    Ok(bytes)
                })
                .collect::<Result<Vec<_>, String>>()?;
            Ok(Message { role: m.role, content: m.content, images })
        })
        .collect()
}

/// A reply from Gemma in this process. With `stream`, chunks arrive as
/// `builtin-chunk` { requestId, content, thinking }. Resolves with the
/// whole reply: { success, content, thinking, doneReason, aborted?, error? }.
#[tauri::command]
async fn builtin_chat(
    app: AppHandle,
    request_id: String,
    file_name: String,
    messages: Vec<ChatMessageIn>,
    num_ctx: Option<u32>,
    think: bool,
    stream: bool,
) -> Value {
    let state = app.state::<AppState>();
    let Some(model_path) = models::resolve(&state.model_dirs(), &file_name) else {
        return json!({ "success": false, "error": "That built-in model isn't downloaded. Download it in Settings." });
    };
    let messages = match messages_in(messages) {
        Ok(m) => m,
        Err(e) => return json!({ "success": false, "error": e }),
    };
    let vision_path = models::vision_for(&state.model_dirs(), &file_name);
    if vision_path.is_none() && messages.iter().any(|m| !m.images.is_empty()) {
        let error = if CATALOG.iter().any(|c| c.file == file_name) {
            "Image support for this model isn't downloaded yet. In Settings > Built-in engine, click \"Add image support\"."
        } else {
            "This built-in model has no image support. To analyze screenshots, add image support in Settings > Built-in engine."
        };
        return json!({ "success": false, "error": error });
    }
    let cancel = Arc::new(AtomicBool::new(false));
    state.streams.lock().unwrap().insert(request_id.clone(), cancel.clone());
    let (tx, rx) = mpsc::channel::<Value>();
    let (a, id) = (app.clone(), request_id.clone());
    let mut content = String::new();
    let mut thinking = String::new();
    let started = state.engine.chat(ChatRequest {
        model_path,
        n_ctx: num_ctx.unwrap_or(DEFAULT_CONTEXT),
        vision_path,
        messages,
        think,
        cancel,
        on_event: Box::new(move |event| match event {
            Event::Thinking { text } => {
                thinking.push_str(&text);
                if stream {
                    let _ = a.emit("builtin-chunk", json!({ "requestId": id, "content": "", "thinking": text }));
                }
            }
            Event::Content { text } => {
                content.push_str(&text);
                if stream {
                    let _ = a.emit("builtin-chunk", json!({ "requestId": id, "content": text, "thinking": "" }));
                }
            }
            Event::Done { stats } => {
                let aborted = stats.finish == "abort";
                let done_reason = if stats.finish == "length" { "length" } else { "stop" };
                let _ = tx.send(json!({
                    "success": true,
                    "content": content,
                    "thinking": thinking,
                    "doneReason": done_reason,
                    "aborted": aborted,
                }));
            }
            Event::Error { message } => {
                let _ = tx.send(json!({ "success": false, "error": message, "content": content, "thinking": thinking }));
            }
            Event::Loading => {}
        }),
    });
    let result = match started {
        Err(e) => json!({ "success": false, "error": e }),
        Ok(()) => tauri::async_runtime::spawn_blocking(move || {
            rx.recv().unwrap_or_else(|_| json!({ "success": false, "error": "The built-in engine stopped unexpectedly" }))
        })
        .await
        .unwrap_or_else(|e| json!({ "success": false, "error": e.to_string() })),
    };
    app.state::<AppState>().streams.lock().unwrap().remove(&request_id);
    result
}

// --- Whisper + audio capture ---

fn whisper_progress(app: &AppHandle, status: &str, message: &str, progress: f64, model: &str) {
    let _ = app.emit("whisper-progress", json!({ "status": status, "message": message, "progress": progress, "model": model }));
}

fn whisper_installed(dir: &Path, model: &whisper::WhisperModel) -> bool {
    dir.join(model.file).metadata().map(|m| m.len() == model.size).unwrap_or(false)
}

/// Make the model ready. It is downloaded (progress on `whisper-progress`)
/// only when the user asked for it (`allow_download`, the Download button):
/// otherwise a missing model answers `missing` and nothing touches the
/// network. Each recording loads it in the capture pipeline.
#[tauri::command]
async fn whisper_load(app: AppHandle, model: String, allow_download: Option<bool>) -> Value {
    let Some(entry) = whisper::find(&model) else {
        return json!({ "status": "error", "error": "Unknown Whisper model" });
    };
    let dir = app.state::<AppState>().whisper_dir();
    if !allow_download.unwrap_or(false) && !whisper_installed(&dir, entry) {
        let state = app.state::<AppState>();
        let mut w = state.whisper.lock().unwrap();
        if w.status == "loading" {
            return json!({ "status": "loading", "model": entry.id });
        }
        w.status = "missing";
        w.error = None;
        let _ = app.emit("whisper-progress", json!({ "status": "missing", "message": "", "progress": 0, "model": entry.id, "size": entry.size }));
        return json!({ "status": "missing", "model": entry.id, "size": entry.size });
    }
    {
        let state = app.state::<AppState>();
        let mut w = state.whisper.lock().unwrap();
        w.status = "loading";
        w.error = None;
    }
    let a = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if whisper_installed(&dir, entry) {
            return Ok(());
        }
        whisper_progress(&a, "download", &format!("Downloading {}…", entry.label), 0.0, entry.id);
        models::download_file(&whisper::url(entry), entry.file, entry.size, entry.sha256, &dir, &AtomicBool::new(false), |d, t| {
            let pct = if t > 0 { d as f64 * 100.0 / t as f64 } else { 0.0 };
            whisper_progress(&a, "download", &format!("Downloading {}… {:.0}%", entry.label, pct), pct, entry.id);
        })
        .map(|_| ())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    let state = app.state::<AppState>();
    let mut w = state.whisper.lock().unwrap();
    match result {
        Ok(()) => {
            w.model = Some(entry.id.to_string());
            w.status = "ready";
            whisper_progress(&app, "ready", "Whisper ready", 100.0, entry.id);
            json!({ "status": "ready", "model": entry.id })
        }
        Err(e) => {
            w.status = "error";
            w.error = Some(e.clone());
            whisper_progress(&app, "error", &e, 0.0, entry.id);
            json!({ "status": "error", "model": entry.id, "error": e })
        }
    }
}

#[tauri::command]
fn whisper_status(state: State<'_, AppState>) -> Value {
    let w = state.whisper.lock().unwrap();
    json!({ "status": if w.status.is_empty() { "idle" } else { w.status }, "model": w.model, "error": w.error })
}

// --- Speaker embeddings (Speakers mode) ---

fn embed_progress(app: &AppHandle, status: &str, message: &str, progress: f64) {
    let _ = app.emit("embed-progress", json!({ "status": status, "message": message, "progress": progress }));
}

fn speaker_dirs(state: &AppState) -> (PathBuf, Vec<PathBuf>) {
    let own = state.whisper_dir();
    let mut dirs = vec![own.clone()];
    dirs.extend(electron_data_dirs().into_iter().map(|d| d.join("whisper-models")));
    (own, dirs)
}

/// Load the speaker model; it is downloaded (from huggingface.co) only when
/// the user asked for it (`allow_download`), otherwise a missing model answers
/// `missing` without touching the network. Recordings in progress embed their
/// next phrases with it.
#[tauri::command]
async fn speaker_load(app: AppHandle, allow_download: Option<bool>) -> Value {
    {
        let state = app.state::<AppState>();
        let mut status = state.speaker_status.lock().unwrap();
        match status.0 {
            "ready" => return json!({ "status": "ready" }),
            "loading" => return json!({ "status": "loading" }),
            _ => {}
        }
        if !allow_download.unwrap_or(false) && speaker::find(&speaker_dirs(&state).1).is_none() {
            *status = ("missing", None);
            return json!({ "status": "missing", "size": speaker::SIZE });
        }
        *status = ("loading", None);
    }
    let a = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = a.state::<AppState>();
        let (own, dirs) = speaker_dirs(&state);
        let path = match speaker::find(&dirs) {
            Some(p) => p,
            None => {
                embed_progress(&a, "download", "Downloading speaker model…", 0.0);
                let file = speaker::FILE.rsplit('/').next().unwrap_or(speaker::FILE);
                models::download_file(&speaker::url(), file, speaker::SIZE, speaker::SHA256, &speaker::model_dir(&own), &AtomicBool::new(false), |d, t| {
                    let pct = if t > 0 { (d as f64 * 100.0 / t as f64).round() } else { 0.0 };
                    embed_progress(&a, "download", &format!("Downloading speaker model… {pct:.0}%"), pct);
                })?
            }
        };
        embed_progress(&a, "download", "Loading speaker model…", 100.0);
        let model = speaker::SpeakerModel::load(&path)?;
        *state.speaker.write().unwrap() = Some(Arc::new(model));
        Ok::<(), String>(())
    })
    .await
    .unwrap_or_else(|e| Err(e.to_string()));
    let state = app.state::<AppState>();
    let mut status = state.speaker_status.lock().unwrap();
    match result {
        Ok(()) => {
            *status = ("ready", None);
            embed_progress(&app, "ready", "Speaker model ready", 100.0);
            json!({ "status": "ready" })
        }
        Err(e) => {
            *status = ("error", Some(e.clone()));
            eprintln!("[speaker] {e}");
            embed_progress(&app, "error", &e, 0.0);
            json!({ "status": "error", "error": e })
        }
    }
}

#[tauri::command]
fn speaker_status(state: State<'_, AppState>) -> Value {
    let status = state.speaker_status.lock().unwrap();
    json!({ "status": status.0, "error": status.1 })
}

/// Capture `source` and transcribe it in this process; results stream as
/// `listen-event` (level, segment, error, stopped…).
#[tauri::command]
fn audio_start(app: AppHandle, state: State<'_, AppState>, source: Source, language: String, model: String, max_segment_seconds: Option<f32>) -> Result<(), String> {
    let mut listening = state.listening.lock().unwrap();
    if listening.is_some() {
        return Err("Already recording".into());
    }
    let entry = whisper::find(&model).ok_or("Unknown Whisper model")?;
    let dir = state.whisper_dir();
    if !whisper_installed(&dir, entry) {
        return Err("The Whisper model isn't downloaded yet".into());
    }
    // A new transcript: speakers and echo memory start over
    let labeler = state.labeler.clone();
    labeler.reset(source == Source::Both);
    let events = app.clone();
    let sink: ghost_ai::listen::EventSink = Arc::new(move |e: ListenEvent| {
        let e = match e {
            ListenEvent::Segment { channel, text, language, audio_ms, transcribe_ms, queued, ended_at, embedding, .. } => {
                // Mic echo of the call (Both mode) never reaches the UI
                let Some(l) = labeler.label(channel, &text, ended_at, embedding.as_deref()) else {
                    let _ = events.emit("listen-event", ListenEvent::Skipped { channel, reason: "echo".into() });
                    return;
                };
                ListenEvent::Segment {
                    channel,
                    text,
                    language,
                    audio_ms,
                    transcribe_ms,
                    queued,
                    ended_at,
                    embedding: None,
                    speaker: l.speaker,
                    question: l.question,
                    retract: l.retract,
                }
            }
            other => other,
        };
        let _ = events.emit("listen-event", e);
    });
    // Capture first (fails fast without a permission or a device); audio is
    // fed once the pipeline exists.
    let target: Arc<OnceLock<Arc<Pipeline>>> = Arc::default();
    let feed = target.clone();
    let last_audio = Arc::new(Mutex::new(Instant::now()));
    let last_sound = Arc::new(Mutex::new(Instant::now()));
    let heard = last_audio.clone();
    let sounded = last_sound.clone();
    let on_audio: ghost_ai::capture::AudioSink = Arc::new(move |channel, samples| {
        if channel == ghost_ai::listen::Channel::Mic {
            let now = Instant::now();
            *heard.lock().unwrap() = now;
            if !is_digital_silence(&samples) {
                *sounded.lock().unwrap() = now;
            }
        }
        if let Some(p) = feed.get() {
            p.feed(channel, &samples)
        }
    });
    let restart = Arc::new(Restart {
        app: app.clone(),
        source,
        on_audio,
        sink: sink.clone(),
        target: target.clone(),
        busy: AtomicBool::new(false),
        recent: Mutex::new(Vec::new()),
        last_audio,
        last_sound,
    });
    let capture = start_capture(&restart)?;
    let pipeline = Pipeline::start(
        dir.join(entry.file),
        language,
        max_segment_seconds.unwrap_or(10.0).clamp(3.0, 30.0),
        state.speaker.clone(),
        sink,
    );
    let _ = target.set(pipeline.clone());
    *listening = Some((Some(capture), pipeline));
    if source != Source::System {
        watch_capture(restart);
    }
    Ok(())
}

/// The microphone delivers audio continuously (silence included), so a mic
/// stream that goes quiet without an error (a device gone, a stalled stream)
/// is restarted too. System audio relies on ScreenCaptureKit's stop error.
/// Ends with the recording.
fn watch_capture(restart: Arc<Restart>) {
    let started = Instant::now();
    let mut warned_silent = false;
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(2));
        let still_recording = {
            let state = restart.app.state::<AppState>();
            let listening = state.listening.lock().unwrap();
            matches!((listening.as_ref(), restart.target.get()), (Some((_, p)), Some(t)) if Arc::ptr_eq(p, t))
        };
        if !still_recording {
            return;
        }
        let quiet = restart.last_audio.lock().unwrap().elapsed();
        if quiet > AUDIO_TIMEOUT && !restart.busy.load(Ordering::SeqCst) {
            *restart.last_audio.lock().unwrap() = Instant::now();
            schedule_restart(&restart, "Audio stopped arriving".into());
        }
        // Audio arrives but every sample has been exactly zero since the
        // recording started: what macOS delivers without the Microphone
        // permission (or a muted device). Once per recording, and never after
        // the mic delivered real sound (then the permission is fine).
        let last_sound = *restart.last_sound.lock().unwrap();
        let ever_sounded = last_sound > started;
        if !warned_silent && !ever_sounded && quiet < AUDIO_TIMEOUT && started.elapsed() > SILENT_MIC_WARNING {
            warned_silent = true;
            (restart.sink)(ListenEvent::Error { message: SILENT_MIC_MESSAGE.into() });
        }
    });
}

/// What a dropped capture needs to start again. macOS can stop a
/// ScreenCaptureKit stream (after ~20 minutes, a display change, sleep…) and a
/// microphone can disappear; the capture then restarts with the same source
/// and keeps feeding the same pipeline, so the transcript goes on.
struct Restart {
    app: AppHandle,
    source: Source,
    on_audio: ghost_ai::capture::AudioSink,
    sink: ghost_ai::listen::EventSink,
    target: Arc<OnceLock<Arc<Pipeline>>>,
    busy: AtomicBool,
    recent: Mutex<Vec<Instant>>,
    /// When the microphone last delivered audio
    last_audio: Arc<Mutex<Instant>>,
    /// When the microphone last delivered a sample that isn't exactly zero
    last_sound: Arc<Mutex<Instant>>,
}

const RESTARTS_PER_MINUTE: usize = 3;
const AUDIO_TIMEOUT: Duration = Duration::from_secs(5);
const SILENT_MIC_WARNING: Duration = Duration::from_secs(4);
const SILENT_MIC_MESSAGE: &str = "The microphone is sending only silence. Check that Ghost AI is allowed in System Settings > Privacy & Security > Microphone, and the input device in Sound settings.";

/// A real microphone always has some noise; exact zeros mean no signal at all
fn is_digital_silence(samples: &[f32]) -> bool {
    samples.iter().all(|&s| s == 0.0)
}

fn start_capture(restart: &Arc<Restart>) -> Result<Capture, String> {
    let r = restart.clone();
    Capture::start(restart.source, restart.on_audio.clone(), Arc::new(move |message| schedule_restart(&r, message)))
}

fn schedule_restart(restart: &Arc<Restart>, message: String) {
    // One restart at a time (a failing stream may report several errors)
    if restart.busy.swap(true, Ordering::SeqCst) {
        return;
    }
    let r = restart.clone();
    std::thread::spawn(move || {
        eprintln!("[audio] {message}; restarting the capture");
        std::thread::sleep(Duration::from_secs(1));
        let allowed = {
            let mut recent = r.recent.lock().unwrap();
            recent.retain(|t| t.elapsed() < Duration::from_secs(60));
            recent.push(Instant::now());
            recent.len() <= RESTARTS_PER_MINUTE
        };
        let state = r.app.state::<AppState>();
        let mut listening = state.listening.lock().unwrap();
        // Still the same recording (not stopped or replaced meanwhile)?
        if let (Some((capture, pipeline)), Some(target)) = (listening.as_mut(), r.target.get()) {
            if Arc::ptr_eq(pipeline, target) {
                if let Some(old) = capture.take() {
                    old.abandon();
                }
                if !allowed {
                    (r.sink)(ListenEvent::Error { message: format!("{message}. It keeps stopping: press Stop, then start again.") });
                } else {
                    match start_capture(&r) {
                        Ok(new) => {
                            eprintln!("[audio] capture restarted");
                            *capture = Some(new);
                        }
                        Err(e) => (r.sink)(ListenEvent::Error { message: format!("{message}. Could not restart it: {e}") }),
                    }
                }
            }
        }
        drop(listening);
        r.busy.store(false, Ordering::SeqCst);
    });
}

/// Stop capturing; the last phrase and the queue are still transcribed, then
/// this resolves (and `listen-event` { type: "stopped" } is sent).
/// Speakers mode on/off and its separation threshold (read for the next phrase)
#[tauri::command]
fn speakers_set(state: State<'_, AppState>, enabled: bool, threshold: Option<f32>) {
    state.labeler.set_speakers(enabled, threshold);
}

/// The user named two labels the same: one person, so `from`'s voice joins `to`
#[tauri::command]
fn speakers_merge(state: State<'_, AppState>, from: String, to: String) {
    state.labeler.merge(&from, &to);
}

/// The transcript was cleared: speakers and echo memory start over
#[tauri::command]
fn transcript_reset(state: State<'_, AppState>) {
    state.labeler.clear();
}

#[tauri::command]
async fn audio_stop(app: AppHandle) {
    let taken = app.state::<AppState>().listening.lock().unwrap().take();
    if let Some((capture, pipeline)) = taken {
        let _ = tauri::async_runtime::spawn_blocking(move || {
            if let Some(capture) = capture {
                capture.stop();
            }
            pipeline.finish();
        })
        .await;
    }
}

/// The page that started them is gone (its process crashed, or it loaded
/// again), and with it the transcript, the Stop button and the recording
/// indicator. Nothing may keep listening to the microphone or the call behind
/// a window that shows no recording: stop the capture, drop the audio not yet
/// transcribed and abort the replies nobody will read.
fn stop_unattended(app: &AppHandle) {
    let app = app.clone();
    // Not on the main thread: a restarting capture may hold the lock
    std::thread::spawn(move || {
        // The first page can load before `setup` creates the state
        let Some(state) = app.try_state::<AppState>() else { return };
        for cancel in state.streams.lock().unwrap().values() {
            cancel.store(true, Ordering::Relaxed);
        }
        let taken = state.listening.lock().unwrap().take();
        if let Some((capture, pipeline)) = taken {
            pipeline.discard();
            state.labeler.clear();
            if let Some(capture) = capture {
                capture.stop();
            }
            eprintln!("[audio] the page is gone: recording stopped");
        }
    });
}

// --- Importing the Electron app's sessions ---

fn imported_list(state: &AppState) -> PathBuf {
    state.data_dir.join("electron-imported.json")
}

/// How many Electron sessions can be imported (no Keychain access yet)
#[tauri::command]
fn sessions_legacy_scan(state: State<'_, AppState>) -> Value {
    let skip = legacy::load_imported(&imported_list(&state));
    json!({ "count": legacy::find(&electron_data_dirs(), &skip).len() })
}

/// Import the Electron app's sessions not imported yet: decrypt them (macOS
/// asks once for the "ghost-ai Safe Storage" Keychain item), save each one
/// through the same sanitizing as any save (sessions already here are kept)
/// and remember the ids, so a session deleted here isn't offered again
#[tauri::command]
async fn sessions_legacy_import(app: AppHandle) -> Value {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let list = imported_list(&state);
        let files = legacy::find(&electron_data_dirs(), &legacy::load_imported(&list));
        let encrypted = files.iter().any(|(_, p)| std::fs::read_to_string(p).map(|t| t.contains("\"encrypted\"")).unwrap_or(false));
        let passwords = if encrypted { legacy::keychain_passwords() } else { Vec::new() };
        eprintln!("[import] {} Electron session file(s), {} key(s) found", files.len(), passwords.len());
        let mut items = Vec::new();
        let mut unreadable = 0;
        for (id, path) in &files {
            match legacy::read(path, &passwords) {
                Some(text) => items.push((id.clone(), text)),
                None => unreadable += 1,
            }
        }
        if unreadable > 0 {
            eprintln!("[import] {unreadable} file(s) couldn't be read");
        }
        let res = state.sessions().import(&items);
        let mut error = res.error;
        if !res.done.is_empty() {
            let mut done = legacy::load_imported(&list);
            done.extend(res.done);
            if let Err(e) = legacy::save_imported(&list, &done) {
                error.get_or_insert(e);
            }
        }
        let mut out = json!({ "imported": res.imported, "failed": res.failed + unreadable, "keyFound": !passwords.is_empty() });
        if let Some(e) = error {
            out["error"] = json!(e);
        }
        out
    })
    .await
    .unwrap_or_else(|e| json!({ "imported": 0, "failed": 0, "error": e.to_string() }))
}

// --- session history (sessions.rs over the encrypted files of vault.rs) ---

#[tauri::command]
async fn sessions_status(app: AppHandle) -> Value {
    // The first call may wait on a Keychain prompt: off the main thread
    let encrypted = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().encrypted()).await.unwrap_or(false);
    json!({ "encrypted": encrypted })
}

/// Sanitized and saved; `deleted` when that session was deleted this run
#[tauri::command]
async fn sessions_save(app: AppHandle, session: Value) -> Value {
    tauri::async_runtime::spawn_blocking(move || json!(app.state::<AppState>().sessions().save(&session)))
        .await
        .unwrap_or_else(|e| json!({ "success": false, "error": e.to_string() }))
}

/// Newest first; a query keeps sessions containing all its words (with a snippet)
#[tauri::command]
async fn sessions_search(app: AppHandle, query: String) -> Value {
    let found = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().search(&query)).await.unwrap_or_default();
    json!({ "sessions": found })
}

#[tauri::command]
async fn sessions_get(app: AppHandle, id: String) -> Value {
    let session = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().get(&id)).await.ok().flatten();
    json!({ "session": session })
}

/// The session as Markdown (History > Export .md), or null
#[tauri::command]
async fn sessions_markdown(app: AppHandle, id: String) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().get(&id).map(|s| ghost_ai::sessions::markdown(&s)))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
async fn sessions_delete(app: AppHandle, id: String) -> Value {
    let deleted = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().delete(&id)).await;
    delete_outcome(deleted.unwrap_or_else(|e| Err(e.to_string())))
}

/// `success` only when nothing was left on disk
fn delete_outcome(result: Result<(), String>) -> Value {
    match result {
        Ok(()) => json!({ "success": true }),
        Err(e) => json!({ "success": false, "error": e }),
    }
}

#[tauri::command]
async fn sessions_delete_all(app: AppHandle) -> Value {
    let deleted = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().sessions().delete_all()).await;
    delete_outcome(deleted.unwrap_or_else(|e| Err(e.to_string())))
}

// --- documents (files read in docs.rs; chunks, index and keyword search in documents.rs) ---

/// The user picks files; each readable one is chunked and added to the index
#[tauri::command]
async fn docs_add(app: AppHandle) -> Value {
    let dialog = app
        .dialog()
        .file()
        .set_title("Add documents")
        .add_filter("Documents", docs::EXTENSIONS);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_files()).await.ok().flatten();
    let Some(paths) = picked else {
        return json!({ "added": [], "errors": [], "canceled": true });
    };
    let result = tauri::async_runtime::spawn_blocking(move || {
        let files = paths.into_iter().filter_map(|p| p.into_path().ok()).map(|p| docs::read(&p)).collect::<Vec<_>>();
        app.state::<AppState>().documents.add(files)
    })
    .await
    .unwrap_or_default();
    json!(result)
}

#[tauri::command]
async fn docs_list(app: AppHandle) -> Value {
    let docs = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().documents.list()).await.unwrap_or_default();
    json!({ "docs": docs })
}

#[tauri::command]
async fn docs_remove(app: AppHandle, id: String) -> Result<Value, String> {
    let docs = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().documents.remove(&id))
        .await
        .unwrap_or_else(|e| Err(e.to_string()))?;
    Ok(json!({ "docs": docs }))
}

#[tauri::command]
async fn docs_set_enabled(app: AppHandle, id: String, enabled: bool) -> Value {
    let docs = tauri::async_runtime::spawn_blocking(move || app.state::<AppState>().documents.set_enabled(&id, enabled))
        .await
        .unwrap_or_default();
    json!({ "docs": docs })
}

/// Excerpts for a request: every enabled document when they fit `maxTokens`, else the best keyword matches
#[tauri::command]
async fn docs_search(app: AppHandle, query: String, k: Option<usize>, max_tokens: Option<usize>) -> Value {
    let chunks = tauri::async_runtime::spawn_blocking(move || {
        app.state::<AppState>().documents.search(&query, k.unwrap_or(documents::TOP_K), max_tokens.unwrap_or(0))
    })
    .await
    .unwrap_or_default();
    json!({ "chunks": chunks })
}

// --- replies ---

/// A reply as safe HTML: GFM, highlighted code, no links, images or raw HTML (markdown.rs)
#[tauri::command]
fn markdown_render(text: String) -> String {
    ghost_ai::markdown::render(&text)
}

// --- files, clipboard, window ---

#[tauri::command]
async fn save_text_file(app: AppHandle, content: String, suggested_name: String, format: Option<String>, title: Option<String>) -> Value {
    let md = format.as_deref() == Some("md");
    let ext = if md { "md" } else { "txt" };
    let name = if suggested_name.to_lowercase().ends_with(&format!(".{ext}")) { suggested_name } else { format!("{suggested_name}.{ext}") };
    let mut dialog = app
        .dialog()
        .file()
        .set_file_name(&name)
        .add_filter(if md { "Markdown" } else { "Text" }, &[ext]);
    if let Some(t) = title {
        dialog = dialog.set_title(t);
    }
    if let Some(docs) = dirs::document_dir() {
        dialog = dialog.set_directory(docs);
    }
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file()).await.ok().flatten();
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return json!({ "success": false, "canceled": true });
    };
    match std::fs::write(&path, content) {
        Ok(()) => json!({ "success": true, "path": path.to_string_lossy() }),
        Err(e) => json!({ "success": false, "error": e.to_string() }),
    }
}

/// On macOS the text stays on this Mac: the usual clipboard is also offered to
/// the user's other Apple devices (Universal Clipboard)
#[tauri::command]
#[cfg_attr(target_os = "macos", allow(unused_variables))]
fn copy_text(app: AppHandle, text: String) -> bool {
    #[cfg(target_os = "macos")]
    return ghost_ai::macos::copy_text_local(&text);
    #[cfg(not(target_os = "macos"))]
    app.clipboard().write_text(text).is_ok()
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum WindowAction {
    Minimize,
    Close,
    IgnoreMouse { value: bool },
    ContentProtection { value: bool },
    Move { x: f64, y: f64 },
    Resize { width: f64, height: f64 },
}

#[tauri::command]
fn window_action(app: AppHandle, window: WebviewWindow, action: WindowAction) {
    let _ = match action {
        WindowAction::Minimize => {
            desktop::hide_overlay(&app);
            Ok(())
        }
        WindowAction::Close => {
            app.exit(0);
            Ok(())
        }
        WindowAction::IgnoreMouse { value } => window.set_ignore_cursor_events(value),
        WindowAction::ContentProtection { value } => {
            desktop::set_hidden_from_capture(&app, value);
            Ok(())
        }
        WindowAction::Move { x, y } => window.set_position(tauri::LogicalPosition::new(x, y)),
        WindowAction::Resize { width, height } => window.set_size(tauri::LogicalSize::new(width, height)),
    };
}

#[tauri::command]
fn app_info(state: State<'_, AppState>) -> Value {
    json!({
        "rssMb": rss_mb(),
        "uptimeS": state.started.elapsed().as_secs(),
        "gpu": if cfg!(target_os = "macos") { "Metal" } else { "CPU" },
    })
}

/// The windows only ever show Ghost AI's own pages: any navigation elsewhere
/// (a link, a form, a script setting `location`) is refused, so the web view
/// can't load or send anything off this machine.
fn navigation_guard<R: tauri::Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("navigation-guard")
        .on_navigation(|_, url| ghost_ai::navigation::is_app_page(url, cfg!(debug_assertions)))
        .build()
}

/// A recording never outlives the page that shows it (`stop_unattended`)
fn unattended_guard<R: tauri::Runtime>(on_new_page: fn(&AppHandle<R>)) -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("unattended-guard")
        .on_page_load(move |webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                on_new_page(webview.app_handle());
            }
        })
        .build()
}

/// WebKit's page process died (crash, out of memory): the window is blank and
/// can't stop anything itself. Stop the recording, then show the app again,
/// unless it just died too (a page that crashes on load must not loop).
#[cfg(target_os = "macos")]
fn page_process_died(webview: &tauri::Webview) {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    if webview.label() != "main" {
        return;
    }
    stop_unattended(webview.app_handle());
    let previous = LAST.lock().unwrap_or_else(|e| e.into_inner()).replace(Instant::now());
    if previous.is_none_or(|t| t.elapsed() > Duration::from_secs(10)) {
        let _ = webview.reload();
    }
}

fn main() {
    // Started by ourselves to read one PDF (pdf.rs): no window, no app state
    if std::env::args_os().nth(1).is_some_and(|a| a == ghost_ai::pdf::WORKER_ARG) {
        ghost_ai::pdf::worker();
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(page_process_died);
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(navigation_guard())
        .plugin(unattended_guard(stop_unattended))
        .manage(desktop::DesktopState::default())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&data_dir)?;
            // Settings, models and the session/document folders: this user only
            vault::restrict(&data_dir, 0o700);
            app.manage(AppState {
                documents: DocumentStore::new(data_dir.join("documents"), vault::system_key),
                data_dir,
                engine: Engine::start(IDLE_UNLOAD),
                started: Instant::now(),
                streams: Mutex::new(HashMap::new()),
                downloads: Mutex::new(HashMap::new()),
                whisper: Mutex::new(WhisperState::default()),
                listening: Mutex::new(None),
                sessions: OnceLock::new(),
                speaker: Default::default(),
                labeler: Arc::default(),
                speaker_status: Mutex::new(("idle", None)),
            });
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
                let _ = apply_vibrancy(&window, NSVisualEffectMaterial::UnderWindowBackground, Some(NSVisualEffectState::Active), None);
            }
            // No Dock icon in the packaged app (Electron hides it in production too)
            #[cfg(target_os = "macos")]
            if !tauri::is_dev() {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            if let Some(window) = app.get_webview_window("main") {
                desktop::apply_overlay_level(&window);
            }
            desktop::create_tray(app.handle())?;
            desktop::register_default_shortcuts(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_load,
            settings_save,
            stream_abort,
            builtin_list,
            builtin_download,
            builtin_cancel,
            builtin_delete,
            builtin_chat,
            whisper_load,
            whisper_status,
            speaker_load,
            speaker_status,
            audio_start,
            audio_stop,
            speakers_set,
            speakers_merge,
            transcript_reset,
            save_text_file,
            sessions_status,
            sessions_legacy_scan,
            sessions_legacy_import,
            sessions_save,
            sessions_search,
            sessions_get,
            sessions_markdown,
            sessions_delete,
            sessions_delete_all,
            docs_add,
            markdown_render,
            docs_list,
            docs_remove,
            docs_set_enabled,
            docs_search,
            copy_text,
            window_action,
            app_info,
            desktop::set_opacity,
            desktop::set_compact_mode,
            desktop::shortcuts_update,
            desktop::shortcuts_suspend,
            desktop::screenshot_capture,
            desktop::screenshot_crop,
            desktop::crop_preview,
            desktop::crop_finish,
            desktop::permission_status,
            desktop::request_mic_permission,
            desktop::open_privacy_settings
        ])
        .run(tauri::generate_context!())
        .expect("error while running Ghost AI");
}
