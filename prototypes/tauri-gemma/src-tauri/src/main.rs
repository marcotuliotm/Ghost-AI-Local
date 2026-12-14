// Ghost Gemma: Tauri prototype of Ghost AI's chat, answering with Gemma 4 run
// by llama.cpp inside this process, and listening to the microphone / system
// audio with whisper.cpp in the same process. No Ollama, no llama-server, no
// Node, no Chromium.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Instant;

use ghost_gemma::capture::{Capture, Source};
use ghost_gemma::engine::{rss_mb, ChatRequest, Engine, Event, DEFAULT_CONTEXT, IDLE_UNLOAD};
use ghost_gemma::gemma::Message;
use ghost_gemma::listen::{ListenEvent, Pipeline};
use ghost_gemma::models::{self, CatalogModel, InstalledModel, CATALOG};
use ghost_gemma::whisper::{self, WhisperModel, WHISPER_CATALOG};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

struct AppState {
    engine: Engine,
    // Models this app downloads; also searched: the Electron app's folder
    own_dir: PathBuf,
    // Stop flag of the reply being generated (one at a time)
    current: Mutex<Option<Arc<AtomicBool>>>,
    downloads: Mutex<HashMap<String, Arc<AtomicBool>>>,
    started: Instant,
    whisper_dir: PathBuf,
    whisper_downloads: Mutex<HashMap<String, Arc<AtomicBool>>>,
    // The running capture + transcription (one at a time)
    listening: Mutex<Option<(Capture, Arc<Pipeline>)>>,
}

impl AppState {
    fn dirs(&self) -> Vec<PathBuf> {
        models::model_dirs(&self.own_dir)
    }
}

#[derive(Serialize)]
struct ModelList {
    catalog: Vec<CatalogModel>,
    installed: Vec<InstalledModel>,
    downloading: Vec<String>,
}

#[tauri::command]
fn list_models(state: State<'_, AppState>) -> ModelList {
    ModelList {
        catalog: CATALOG.to_vec(),
        installed: models::installed(&state.dirs()),
        downloading: state.downloads.lock().unwrap().keys().cloned().collect(),
    }
}

#[derive(Clone, Serialize)]
struct DownloadProgress {
    id: String,
    downloaded: u64,
    total: u64,
    done: bool,
    error: Option<String>,
}

#[tauri::command]
fn download_model(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let model = CATALOG.iter().find(|m| m.id == id).ok_or("Unknown model")?.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut downloads = state.downloads.lock().unwrap();
        if downloads.contains_key(&id) {
            return Ok(());
        }
        downloads.insert(id.clone(), cancel.clone());
    }
    let dir = state.own_dir.clone();
    std::thread::spawn(move || {
        let emit = |downloaded, total, done, error: Option<String>| {
            let _ = app.emit("download-progress", DownloadProgress { id: model.id.into(), downloaded, total, done, error });
        };
        let result = models::download(&model, &dir, &cancel, |d, t| emit(d, t, false, None));
        app.state::<AppState>().downloads.lock().unwrap().remove(model.id);
        match result {
            Ok(_) => emit(model.size, model.size, true, None),
            Err(e) => emit(0, model.size, true, Some(e)),
        }
    });
    Ok(())
}

#[tauri::command]
fn cancel_download(state: State<'_, AppState>, id: String) {
    if let Some(flag) = state.downloads.lock().unwrap().get(&id) {
        flag.store(true, Ordering::Relaxed);
    }
}

/// Start a reply; it streams as `chat-event` events tagged with `request_id`
#[tauri::command]
fn chat(
    app: AppHandle,
    state: State<'_, AppState>,
    request_id: String,
    file: String,
    messages: Vec<Message>,
    think: bool,
    n_ctx: Option<u32>,
) -> Result<(), String> {
    let model_path = models::resolve(&state.dirs(), &file).ok_or("That model isn't downloaded")?;
    let cancel = Arc::new(AtomicBool::new(false));
    *state.current.lock().unwrap() = Some(cancel.clone());
    state.engine.chat(ChatRequest {
        model_path,
        n_ctx: n_ctx.unwrap_or(DEFAULT_CONTEXT),
        messages,
        think,
        cancel,
        on_event: Box::new(move |event: Event| {
            let _ = app.emit("chat-event", serde_json::json!({ "requestId": request_id, "event": event }));
        }),
    })
}

#[tauri::command]
fn stop(state: State<'_, AppState>) {
    if let Some(flag) = state.current.lock().unwrap().take() {
        flag.store(true, Ordering::Relaxed);
    }
}

// --- listening (system audio / microphone → Whisper) ---

#[derive(Serialize)]
struct WhisperList {
    catalog: Vec<WhisperModel>,
    installed: Vec<String>,
    downloading: Vec<String>,
}

fn whisper_installed(dir: &std::path::Path) -> Vec<String> {
    WHISPER_CATALOG
        .iter()
        .filter(|m| dir.join(m.file).metadata().map(|md| md.len() == m.size).unwrap_or(false))
        .map(|m| m.file.to_string())
        .collect()
}

#[tauri::command]
fn whisper_models(state: State<'_, AppState>) -> WhisperList {
    WhisperList {
        catalog: WHISPER_CATALOG.to_vec(),
        installed: whisper_installed(&state.whisper_dir),
        downloading: state.whisper_downloads.lock().unwrap().keys().cloned().collect(),
    }
}

#[tauri::command]
fn download_whisper(app: AppHandle, state: State<'_, AppState>, file: String) -> Result<(), String> {
    let model = whisper::catalog_entry(&file).ok_or("Unknown Whisper model")?.clone();
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut downloads = state.whisper_downloads.lock().unwrap();
        if downloads.contains_key(&file) {
            return Ok(());
        }
        downloads.insert(file.clone(), cancel.clone());
    }
    let dir = state.whisper_dir.clone();
    std::thread::spawn(move || {
        let emit = |downloaded, total, done, error: Option<String>| {
            let _ = app.emit("whisper-progress", DownloadProgress { id: model.file.into(), downloaded, total, done, error });
        };
        let result = models::download_file(&whisper::url(&model), model.file, model.size, &dir, &cancel, |d, t| {
            emit(d, t, false, None)
        });
        app.state::<AppState>().whisper_downloads.lock().unwrap().remove(model.file);
        match result {
            Ok(_) => emit(model.size, model.size, true, None),
            Err(e) => emit(0, model.size, true, Some(e)),
        }
    });
    Ok(())
}

/// Start capturing `source` and transcribing it; results stream as
/// `listen-event` events (levels, segments, errors, stopped).
#[tauri::command]
fn start_listening(
    app: AppHandle,
    state: State<'_, AppState>,
    source: Source,
    language: String,
    whisper: String,
    max_segment_seconds: Option<f32>,
) -> Result<(), String> {
    let mut listening = state.listening.lock().unwrap();
    if listening.is_some() {
        return Err("Already listening".into());
    }
    let entry = whisper::catalog_entry(&whisper).ok_or("Unknown Whisper model")?;
    let model = state.whisper_dir.join(entry.file);
    if !whisper_installed(&state.whisper_dir).contains(&whisper) {
        return Err("Download the Whisper model first".into());
    }
    let events = app.clone();
    let sink: ghost_gemma::listen::EventSink = Arc::new(move |e: ListenEvent| {
        let _ = events.emit("listen-event", e);
    });
    // Capture first (it fails fast without a permission or a device), so a
    // failed start never loads Whisper; audio is fed once the pipeline exists.
    let target: Arc<OnceLock<Arc<Pipeline>>> = Arc::default();
    let feed = target.clone();
    let errors = sink.clone();
    let capture = Capture::start(
        source,
        Arc::new(move |channel, samples| {
            if let Some(p) = feed.get() {
                p.feed(channel, &samples)
            }
        }),
        Arc::new(move |message| errors(ListenEvent::Error { message })),
    )?;
    let pipeline = Pipeline::start(model, language, max_segment_seconds.unwrap_or(10.0).clamp(3.0, 30.0), sink);
    let _ = target.set(pipeline.clone());
    *listening = Some((capture, pipeline));
    Ok(())
}

/// Stop capturing; the last phrase and the queue are still transcribed, then
/// `listen-event` { type: "stopped" } arrives.
#[tauri::command]
fn stop_listening(state: State<'_, AppState>) {
    if let Some((capture, pipeline)) = state.listening.lock().unwrap().take() {
        std::thread::spawn(move || {
            capture.stop();
            pipeline.finish();
        });
    }
}

#[derive(Serialize)]
struct AppInfo {
    rss_mb: Option<u64>,
    uptime_s: u64,
    folders: Vec<String>,
    gpu: &'static str,
}

#[tauri::command]
fn app_info(state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        rss_mb: rss_mb(),
        uptime_s: state.started.elapsed().as_secs(),
        folders: state.dirs().iter().map(|d| d.to_string_lossy().to_string()).collect(),
        gpu: if cfg!(target_os = "macos") { "Metal" } else { "CPU" },
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            let own_dir = data.join("models");
            app.manage(AppState {
                engine: Engine::start(IDLE_UNLOAD),
                own_dir,
                current: Mutex::new(None),
                downloads: Mutex::new(HashMap::new()),
                started: Instant::now(),
                whisper_dir: whisper::models_dir(&data),
                whisper_downloads: Mutex::new(HashMap::new()),
                listening: Mutex::new(None),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            list_models,
            download_model,
            cancel_download,
            chat,
            stop,
            app_info,
            whisper_models,
            download_whisper,
            start_listening,
            stop_listening
        ])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
