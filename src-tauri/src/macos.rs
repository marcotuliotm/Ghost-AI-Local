//! macOS calls Tauri has no API for: window opacity, level and traffic
//! lights (NSWindow), the screen under the pointer, Screen Recording and
//! microphone permissions, and screenshots (ScreenCaptureKit).
//!
//! Window functions take the `NSWindow*` from `WebviewWindow::ns_window()` and
//! must run on the main thread.

use std::ffi::c_void;
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::msg_send;
use objc2_foundation::NSString;

#[repr(C)]
#[derive(Clone, Copy)]
struct CGPoint {
    x: f64,
    y: f64,
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGEventCreate(source: *const c_void) -> *mut c_void;
    fn CGEventGetLocation(event: *mut c_void) -> CGPoint;
    fn CGDisplayCopyDisplayMode(display: u32) -> *mut c_void;
    fn CGDisplayModeGetPixelWidth(mode: *mut c_void) -> usize;
    fn CGDisplayModeGetPixelHeight(mode: *mut c_void) -> usize;
    fn CGDisplayModeRelease(mode: *mut c_void);
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(cf: *const c_void);
}

#[link(name = "AVFoundation", kind = "framework")]
extern "C" {
    static AVMediaTypeAudio: &'static NSString;
}

fn ns_window<'a>(ptr: *mut c_void) -> Option<&'a AnyObject> {
    // SAFETY: Tauri hands out a live NSWindow pointer for the window's lifetime
    unsafe { (ptr as *const AnyObject).as_ref() }
}

/// Whole-window opacity (Electron's BrowserWindow.setOpacity)
pub fn set_window_alpha(window: *mut c_void, alpha: f64) {
    if let Some(w) = ns_window(window) {
        let alpha = alpha.clamp(0.1, 1.0);
        unsafe {
            let _: () = msg_send![w, setAlphaValue: alpha];
        }
    }
}

/// Show or hide the close / minimize / zoom buttons
pub fn set_traffic_lights(window: *mut c_void, visible: bool) {
    if let Some(w) = ns_window(window) {
        for kind in 0usize..3 {
            unsafe {
                let button: *mut AnyObject = msg_send![w, standardWindowButton: kind];
                if let Some(button) = button.as_ref() {
                    let _: () = msg_send![button, setHidden: !visible];
                }
            }
        }
    }
}

// NSWindowLevel values: kCGFloatingWindowLevel = 3, kCGScreenSaverWindowLevel = 1000
const FLOATING_LEVEL: isize = 3;
const SCREEN_SAVER_LEVEL: isize = 1000;
// NSWindowCollectionBehavior
const CAN_JOIN_ALL_SPACES: usize = 1 << 0;
const FULL_SCREEN_AUXILIARY: usize = 1 << 8;

/// The overlay floats above other apps, also over full-screen ones, on every
/// Space (Electron: setAlwaysOnTop(true, 'floating', 1) + visibleOnFullScreen)
pub fn set_overlay_level(window: *mut c_void) {
    set_level(window, FLOATING_LEVEL + 1);
}

/// Above everything, menu bar included (the crop selection overlay)
pub fn set_screen_saver_level(window: *mut c_void) {
    set_level(window, SCREEN_SAVER_LEVEL + 1);
}

fn set_level(window: *mut c_void, level: isize) {
    if let Some(w) = ns_window(window) {
        unsafe {
            let _: () = msg_send![w, setLevel: level];
            let behavior: usize = msg_send![w, collectionBehavior];
            let _: () = msg_send![w, setCollectionBehavior: behavior | CAN_JOIN_ALL_SPACES | FULL_SCREEN_AUXILIARY];
        }
    }
}

// NSPasteboardContentsOptions.currentHostOnly
const CURRENT_HOST_ONLY: usize = 1 << 0;

/// Copy text to the clipboard of this Mac only. A plain write is shared with
/// the user's other Apple devices (Universal Clipboard, on by default with
/// Handoff), so a copied transcript or reply would leave the machine.
pub fn copy_text_local(text: &str) -> bool {
    let Some(cls) = AnyClass::get(c"NSPasteboard") else { return false };
    let text = NSString::from_str(text);
    // The value of NSPasteboardTypeString
    let kind = NSString::from_str("public.utf8-plain-text");
    unsafe {
        let pasteboard: *mut AnyObject = msg_send![cls, generalPasteboard];
        let Some(pasteboard) = pasteboard.as_ref() else { return false };
        // Also clears the previous contents
        let _: isize = msg_send![pasteboard, prepareForNewContentsWithOptions: CURRENT_HOST_ONLY];
        let ok: Bool = msg_send![pasteboard, setString: &*text, forType: &*kind];
        ok.as_bool()
    }
}

/// The pointer, in global display points (top-left origin)
pub fn pointer_location() -> (f64, f64) {
    unsafe {
        let event = CGEventCreate(std::ptr::null());
        if event.is_null() {
            return (0.0, 0.0);
        }
        let p = CGEventGetLocation(event);
        CFRelease(event);
        (p.x, p.y)
    }
}

/// Screen Recording permission (needed for system audio and screenshots).
/// macOS has no "not determined" state for it, and no prompt API we use.
pub fn screen_permission() -> &'static str {
    if unsafe { CGPreflightScreenCaptureAccess() } {
        "granted"
    } else {
        "denied"
    }
}

fn capture_device() -> Option<&'static AnyClass> {
    AnyClass::get(c"AVCaptureDevice")
}

/// Microphone permission, as Electron's systemPreferences.getMediaAccessStatus
pub fn mic_status() -> &'static str {
    let Some(cls) = capture_device() else { return "unknown" };
    let status: isize = unsafe { msg_send![cls, authorizationStatusForMediaType: AVMediaTypeAudio] };
    match status {
        0 => "not-determined",
        1 => "restricted",
        2 => "denied",
        3 => "granted",
        _ => "unknown",
    }
}

/// Ask for the microphone (macOS shows its prompt the first time). Blocks
/// until the user answers, so call it off the main thread.
pub fn request_mic() -> bool {
    match mic_status() {
        "granted" => return true,
        "not-determined" => {}
        _ => return false,
    }
    let Some(cls) = capture_device() else { return false };
    let (tx, rx) = mpsc::channel::<bool>();
    let block = RcBlock::new(move |granted: Bool| {
        let _ = tx.send(granted.as_bool());
    });
    unsafe {
        let _: () = msg_send![cls, requestAccessForMediaType: AVMediaTypeAudio, completionHandler: &*block];
    }
    rx.recv_timeout(Duration::from_secs(300)).unwrap_or(false)
}

/// A display captured at its native (Retina) resolution
pub struct DisplayShot {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// The display's frame in global points (x, y, width, height)
    pub frame: (f64, f64, f64, f64),
}

/// Capture the display under the pointer, leaving this app's own windows out
/// (macOS 14+; needs Screen Recording permission).
pub fn capture_display_under_pointer() -> Result<DisplayShot, String> {
    use screencapturekit::prelude::*;
    use screencapturekit::screenshot_manager::{CGImageExt, SCScreenshotManager};

    let content = SCShareableContent::get().map_err(|e| {
        format!("Can't capture the screen ({e:?}). Allow Ghost AI in System Settings > Privacy & Security > Screen & System Audio Recording.")
    })?;
    let (px, py) = pointer_location();
    let displays = content.displays();
    let display = displays
        .iter()
        .find(|d| {
            let f = d.frame();
            px >= f.origin.x && px < f.origin.x + f.size.width && py >= f.origin.y && py < f.origin.y + f.size.height
        })
        .or_else(|| displays.first())
        .ok_or("No display found")?;
    let f = display.frame();

    let (pw, ph) = unsafe {
        let mode = CGDisplayCopyDisplayMode(display.display_id());
        if mode.is_null() {
            (display.width() as usize, display.height() as usize)
        } else {
            let size = (CGDisplayModeGetPixelWidth(mode), CGDisplayModeGetPixelHeight(mode));
            CGDisplayModeRelease(mode);
            size
        }
    };

    let pid = std::process::id() as i32;
    let apps = content.applications();
    let own: Vec<&SCRunningApplication> = apps.iter().filter(|a| a.process_id() == pid).collect();
    let filter = SCContentFilter::create()
        .with_display(display)
        .with_excluding_windows(&[])
        .with_excluding_applications(&own, &[])
        .build()
        .map_err(|e| format!("Screenshot failed: {e:?}"))?;
    let config = SCStreamConfiguration::new()
        .with_width(pw as u32)
        .with_height(ph as u32)
        .with_shows_cursor(false);
    let image = SCScreenshotManager::capture_image(&filter, &config).map_err(|e| format!("Screenshot failed: {e:?}"))?;
    let rgba = image.rgba_data().map_err(|e| format!("Screenshot failed: {e:?}"))?;
    Ok(DisplayShot {
        rgba,
        width: image.width() as u32,
        height: image.height() as u32,
        frame: (f.origin.x, f.origin.y, f.size.width, f.size.height),
    })
}
