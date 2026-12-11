// Ghost Gemma: Tauri prototype of Ghost AI's chat, answering with Gemma 4 run
// by llama.cpp inside this process. No Ollama, no llama-server, no Node.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use ghost_gemma::engine::{rss_mb, ChatRequest, Engine, Event, DEFAULT_CONTEXT, IDLE_UNLOAD};
use ghost_gemma::gemma::Message;
use ghost_gemma::models::{self, CatalogModel, InstalledModel, CATALOG};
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
            let own_dir = app.path().app_data_dir()?.join("models");
            app.manage(AppState {
                engine: Engine::start(IDLE_UNLOAD),
                own_dir,
                current: Mutex::new(None),
                downloads: Mutex::new(HashMap::new()),
                started: Instant::now(),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![list_models, download_model, cancel_download, chat, stop, app_info])
        .run(tauri::generate_context!())
        .expect("error while running the app");
}
