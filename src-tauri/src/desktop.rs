// Desktop integration: the overlay window (visibility, opacity, compact mode,
// level), global shortcuts, the menu-bar tray, screenshots (full and crop)
// and the macOS permissions the onboarding checks. The renderer reaches them
// through src/platform/tauri.ts.

use std::collections::HashMap;
use std::str::FromStr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};

use ghost_ai::geometry::{compact_bounds, Rect, COMPACT_SIZE, WINDOW_MIN_SIZE};
use ghost_ai::screen::{self, Screenshot};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Shortcut actions, in the tray's order (src/lib/shortcuts.ts ShortcutAction)
pub const ACTIONS: [&str; 5] = ["toggleOverlay", "screenshot", "cropScreenshot", "focusInput", "compactMode"];

#[derive(Default)]
pub struct DesktopState {
    /// Window bounds to restore when leaving compact mode (None = not compact)
    normal_bounds: Mutex<Option<(PhysicalPosition<i32>, PhysicalSize<u32>)>>,
    shortcuts: Mutex<Shortcuts>,
    /// The crop overlay in progress: its capture and where to send the result
    crop: Mutex<Option<CropSession>>,
    /// Settings > Privacy "Hide from screen sharing" is off. Starts false:
    /// the windows are hidden from capture until the settings say otherwise,
    /// as the main window is (`contentProtected` in tauri.conf.json)
    shown_to_capture: AtomicBool,
}

#[derive(Default)]
struct Shortcuts {
    /// action → Electron accelerator, as stored in settings
    accelerators: HashMap<String, String>,
    /// action → label for the tray ("Cmd+Shift+G"), formatted by the renderer
    labels: HashMap<String, String>,
    suspended: bool,
}

struct CropSession {
    shot: Screenshot,
    done: mpsc::Sender<Option<String>>,
}

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn on_main_thread(window: &WebviewWindow, f: impl FnOnce(*mut std::ffi::c_void) + Send + 'static) {
    #[cfg(target_os = "macos")]
    if let Ok(ptr) = window.ns_window() {
        let ptr = ptr as usize;
        let _ = window.run_on_main_thread(move || f(ptr as *mut std::ffi::c_void));
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (window, f);
}

/// Above other apps, also over full-screen ones, on every Space
pub fn apply_overlay_level(window: &WebviewWindow) {
    #[cfg(target_os = "macos")]
    on_main_thread(window, ghost_ai::macos::set_overlay_level);
    let _ = window.set_always_on_top(true);
}

// --- visibility ---

pub fn toggle_overlay(app: &AppHandle) {
    let Some(window) = main_window(app) else { return };
    let visible = window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false);
    if visible {
        let _ = window.hide();
    } else {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        apply_overlay_level(&window);
    }
    let _ = app.emit_to("main", "overlay-visibility", !visible);
}

fn show_overlay(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        if !window.is_visible().unwrap_or(false) {
            toggle_overlay(app);
        }
    }
}

pub fn hide_overlay(app: &AppHandle) {
    if let Some(window) = main_window(app) {
        let _ = window.hide();
        let _ = app.emit_to("main", "overlay-visibility", false);
    }
}

/// What a global shortcut or tray item does
pub fn run_action(app: &AppHandle, action: &str) {
    match action {
        "toggleOverlay" => toggle_overlay(app),
        "screenshot" | "cropScreenshot" => {
            let app = app.clone();
            let crop = action == "cropScreenshot";
            tauri::async_runtime::spawn(async move {
                let shot = if crop { crop_screenshot(&app).await } else { full_screenshot().await };
                if let Some(shot) = shot {
                    let _ = app.emit_to("main", "screenshot-captured", shot);
                }
            });
        }
        "focusInput" => {
            show_overlay(app);
            let _ = app.emit_to("main", "focus-input", ());
        }
        "compactMode" => {
            // The renderer owns the view; it answers with set_compact_mode
            show_overlay(app);
            let _ = app.emit_to("main", "toggle-compact", ());
        }
        _ => {}
    }
}

// --- window: opacity, compact mode ---

#[tauri::command]
pub fn set_opacity(window: WebviewWindow, opacity: f64) {
    #[cfg(target_os = "macos")]
    on_main_thread(&window, move |w| ghost_ai::macos::set_window_alpha(w, opacity));
    #[cfg(not(target_os = "macos"))]
    let _ = (window, opacity);
}

/// Compact mode: shrink to a small card at the window's top-right corner, and
/// restore the previous bounds on the way out. Click-through is driven by the
/// renderer (window_action ignoreMouse), which re-enables the mouse over its controls.
#[tauri::command]
pub fn set_compact_mode(window: WebviewWindow, state: State<'_, DesktopState>, enabled: bool) {
    let mut normal = state.normal_bounds.lock().unwrap();
    let scale = window.scale_factor().unwrap_or(1.0);
    if enabled && normal.is_none() {
        let (Ok(pos), Ok(size)) = (window.outer_position(), window.outer_size()) else { return };
        *normal = Some((pos, size));
        let monitor = window.current_monitor().ok().flatten();
        let work = monitor
            .map(|m| {
                let a = m.work_area();
                Rect { x: a.position.x as f64, y: a.position.y as f64, width: a.size.width as f64, height: a.size.height as f64 }
            })
            .unwrap_or(Rect { x: pos.x as f64, y: pos.y as f64, width: size.width as f64, height: size.height as f64 });
        let current = Rect { x: pos.x as f64, y: pos.y as f64, width: size.width as f64, height: size.height as f64 };
        // Physical pixels throughout: the card's size scales with the display
        let card = compact_bounds(current, work, (COMPACT_SIZE.0 * scale, COMPACT_SIZE.1 * scale));
        // No traffic lights on the card: they'd cover its toolbar, and a stray
        // click on the red one would quit mid-call
        #[cfg(target_os = "macos")]
        on_main_thread(&window, |w| ghost_ai::macos::set_traffic_lights(w, false));
        let _ = window.set_min_size(None::<LogicalSize<f64>>);
        let _ = window.set_size(PhysicalSize::new(card.width.round() as u32, card.height.round() as u32));
        let _ = window.set_position(PhysicalPosition::new(card.x.round() as i32, card.y.round() as i32));
    } else if !enabled {
        if let Some((pos, size)) = normal.take() {
            let _ = window.set_ignore_cursor_events(false);
            #[cfg(target_os = "macos")]
            on_main_thread(&window, |w| ghost_ai::macos::set_traffic_lights(w, true));
            let _ = window.set_size(size);
            let _ = window.set_position(pos);
            let _ = window.set_min_size(Some(LogicalSize::new(WINDOW_MIN_SIZE.0, WINDOW_MIN_SIZE.1)));
        }
    }
}

// --- global shortcuts ---

fn register_shortcuts(app: &AppHandle, accelerators: &HashMap<String, String>) -> Vec<String> {
    let gs = app.global_shortcut();
    if let Err(e) = gs.unregister_all() {
        eprintln!("[shortcuts] unregister failed: {e}");
    }
    let mut failed = Vec::new();
    for action in ACTIONS {
        let accelerator = accelerators.get(action).cloned().unwrap_or_default();
        let result = ghost_ai::geometry::accelerator_for_plugin(&accelerator)
            .ok_or_else(|| "unsupported key".to_string())
            .and_then(|acc| Shortcut::from_str(&acc).map_err(|e| e.to_string()))
            .and_then(|shortcut| {
                gs.on_shortcut(shortcut, move |app, _shortcut, event| {
                    if event.state == ShortcutState::Pressed {
                        run_action(app, action);
                    }
                })
                .map_err(|e| e.to_string())
            });
        match result {
            Ok(()) => {}
            Err(e) => {
                eprintln!("[shortcuts] {action} = {accelerator}: failed ({e})");
                failed.push(action.to_string());
            }
        }
    }
    failed
}

/// The defaults (src/lib/shortcuts.ts DEFAULT_SHORTCUTS), registered at startup
/// like Electron does; the renderer replaces them once settings are loaded.
pub fn register_default_shortcuts(app: &AppHandle) {
    let defaults: HashMap<String, String> = [
        ("toggleOverlay", "CommandOrControl+Shift+G"),
        ("screenshot", "CommandOrControl+Shift+S"),
        ("cropScreenshot", "CommandOrControl+Shift+X"),
        ("focusInput", "CommandOrControl+Shift+A"),
        ("compactMode", "CommandOrControl+Shift+M"),
    ]
    .into_iter()
    .map(|(a, k)| (a.to_string(), k.to_string()))
    .collect();
    register_shortcuts(app, &defaults);
    app.state::<DesktopState>().shortcuts.lock().unwrap().accelerators = defaults;
}

/// Apply the shortcuts from Settings; reports the ones that failed (invalid,
/// or a combination another app already owns). Also relabels the tray.
#[tauri::command]
pub fn shortcuts_update(app: AppHandle, state: State<'_, DesktopState>, shortcuts: HashMap<String, String>, labels: HashMap<String, String>) -> Value {
    let mut s = state.shortcuts.lock().unwrap();
    s.accelerators = shortcuts;
    s.labels = labels;
    let failed = if s.suspended { Vec::new() } else { register_shortcuts(&app, &s.accelerators) };
    let _ = update_tray_menu(&app, &s.labels);
    json!({ "failed": failed })
}

/// While a shortcut is being recorded in Settings, the current ones must not fire
#[tauri::command]
pub fn shortcuts_suspend(app: AppHandle, state: State<'_, DesktopState>, suspend: bool) {
    let mut s = state.shortcuts.lock().unwrap();
    s.suspended = suspend;
    if suspend {
        let _ = app.global_shortcut().unregister_all();
    } else {
        register_shortcuts(&app, &s.accelerators);
    }
}

// --- tray ---

fn tray_menu(app: &AppHandle, labels: &HashMap<String, String>) -> tauri::Result<Menu<tauri::Wry>> {
    let label = |text: &str, action: &str| match labels.get(action) {
        Some(l) if !l.is_empty() => format!("{text} ({l})"),
        _ => text.to_string(),
    };
    Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "toggleOverlay", label("Show/Hide", "toggleOverlay"), true, None::<&str>)?,
            &MenuItem::with_id(app, "screenshot", label("Screenshot", "screenshot"), true, None::<&str>)?,
            &MenuItem::with_id(app, "cropScreenshot", label("Crop Screenshot", "cropScreenshot"), true, None::<&str>)?,
            &MenuItem::with_id(app, "compactMode", label("Compact Mode", "compactMode"), true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "Settings", true, None::<&str>)?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
        ],
    )
}

fn update_tray_menu(app: &AppHandle, labels: &HashMap<String, String>) -> tauri::Result<()> {
    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(tray_menu(app, labels)?))?;
    }
    Ok(())
}

pub fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    // Small black dot, a template image so macOS tints it for the menu bar
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?;
    TrayIconBuilder::with_id("main")
        .icon_templated(icon)
        .tooltip("Ghost AI")
        .menu(&tray_menu(app, &HashMap::new())?)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "settings" => {
                let _ = app.emit_to("main", "open-settings", ());
                show_overlay(app);
            }
            "quit" => app.exit(0),
            action => run_action(app, action),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                toggle_overlay(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

// --- screenshots ---

async fn capture() -> Result<Screenshot, String> {
    tauri::async_runtime::spawn_blocking(screen::capture).await.map_err(|e| e.to_string())?
}

/// The display under the pointer, downscaled for the model (PNG data URL)
async fn full_screenshot() -> Option<String> {
    match capture().await {
        Ok(shot) => tauri::async_runtime::spawn_blocking(move || screen::full_data_url(&shot).ok()).await.ok().flatten(),
        Err(e) => {
            eprintln!("Screenshot failed: {e}");
            None
        }
    }
}

/// Region screenshot: a selection overlay opens over the display under the
/// pointer; the crop is cut from the native-resolution capture.
async fn crop_screenshot(app: &AppHandle) -> Option<String> {
    let shot = match capture().await {
        Ok(shot) => shot,
        Err(e) => {
            eprintln!("Screenshot failed: {e}");
            return None;
        }
    };
    let state = app.state::<DesktopState>();
    let (origin, view) = (shot.origin, shot.view);
    let (tx, rx) = mpsc::channel();
    {
        let mut crop = state.crop.lock().unwrap();
        if crop.is_some() {
            return None; // one selection at a time
        }
        *crop = Some(CropSession { shot, done: tx });
    }
    // The page is the React app; src/main.tsx renders the crop view in
    // the window labeled "crop".
    let built = WebviewWindowBuilder::new(app, "crop", WebviewUrl::App("index.html".into()))
        .title("Ghost AI crop")
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .always_on_top(true)
        .shadow(false)
        .visible(false)
        // Like the main window: a screen share or recording must not show
        // the overlay (it would reveal Ghost AI to the call) unless the user
        // turned "Hide from screen sharing" off
        .content_protected(!state.shown_to_capture.load(Ordering::Relaxed))
        .position(origin.0, origin.1)
        .inner_size(view.0, view.1)
        .build();
    match built {
        Ok(window) => {
            #[cfg(target_os = "macos")]
            on_main_thread(&window, ghost_ai::macos::set_screen_saver_level);
            let _ = window.show();
            let _ = window.set_focus();
            let app2 = app.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    finish_crop(&app2, None);
                }
            });
        }
        Err(e) => {
            eprintln!("Crop window failed: {e}");
            state.crop.lock().unwrap().take();
            return None;
        }
    }
    tauri::async_runtime::spawn_blocking(move || rx.recv().ok().flatten()).await.ok().flatten()
}

/// Settings > Privacy "Hide from screen sharing": applied to every window
/// of the app (the main window and the crop overlay, open now or later)
pub fn set_hidden_from_capture(app: &AppHandle, hidden: bool) {
    app.state::<DesktopState>().shown_to_capture.store(!hidden, Ordering::Relaxed);
    for window in app.webview_windows().values() {
        let _ = window.set_content_protected(hidden);
    }
}

fn finish_crop(app: &AppHandle, result: Option<String>) {
    if let Some(session) = app.state::<DesktopState>().crop.lock().unwrap().take() {
        let _ = session.done.send(result);
    }
    if let Some(window) = app.get_webview_window("crop") {
        let _ = window.destroy();
    }
}

#[tauri::command]
pub async fn screenshot_capture() -> Option<String> {
    full_screenshot().await
}

#[tauri::command]
pub async fn screenshot_crop(app: AppHandle) -> Option<String> {
    crop_screenshot(&app).await
}

/// The crop page's background: the capture as a JPEG
#[tauri::command]
pub fn crop_preview(state: State<'_, DesktopState>) -> Option<String> {
    let crop = state.crop.lock().unwrap();
    crop.as_ref().and_then(|c| screen::preview_data_url(&c.shot).ok())
}

#[derive(Deserialize)]
pub struct Selection {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

/// The crop page's answer: a selection in CSS pixels over a `view_width` ×
/// `view_height` page, or none (Esc)
#[tauri::command]
pub fn crop_finish(app: AppHandle, selection: Option<Selection>, view_width: f64, view_height: f64) {
    let result = selection.and_then(|s| {
        let state = app.state::<DesktopState>();
        let crop = state.crop.lock().unwrap();
        let session = crop.as_ref()?;
        let rect = Rect { x: s.x, y: s.y, width: s.width, height: s.height };
        screen::crop_data_url(&session.shot, rect, (view_width, view_height)).ok().flatten()
    });
    finish_crop(&app, result);
}

// --- permissions (onboarding) ---

/// "microphone" | "screen" → granted / denied / not-determined / restricted / unknown
#[tauri::command]
pub fn permission_status(kind: String) -> Value {
    #[cfg(target_os = "macos")]
    let status = match kind.as_str() {
        "microphone" => ghost_ai::macos::mic_status(),
        "screen" => ghost_ai::macos::screen_permission(),
        _ => "unknown",
    };
    #[cfg(not(target_os = "macos"))]
    let status = {
        let _ = kind;
        "granted"
    };
    json!({ "status": status })
}

#[tauri::command]
pub async fn request_mic_permission() -> Value {
    #[cfg(target_os = "macos")]
    let granted = tauri::async_runtime::spawn_blocking(ghost_ai::macos::request_mic).await.unwrap_or(false);
    #[cfg(not(target_os = "macos"))]
    let granted = true;
    json!({ "granted": granted })
}

/// System Settings privacy panes the onboarding may open — fixed URLs only
#[tauri::command]
pub fn open_privacy_settings(kind: String) -> Value {
    let url = match kind.as_str() {
        "microphone" => "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        "screen" => "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        _ => return json!({ "opened": false }),
    };
    let opened = cfg!(target_os = "macos") && std::process::Command::new("open").arg(url).status().map(|s| s.success()).unwrap_or(false);
    json!({ "opened": opened })
}
