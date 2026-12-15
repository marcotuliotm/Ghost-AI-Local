//! Window and screenshot geometry, and Electron-accelerator translation.
//! Pure functions shared by the app (src/main.rs); ports of src/lib/compact.ts
//! and src/lib/screenshot.ts so both versions behave the same.

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// Compact card size, in points (src/lib/compact.ts COMPACT_SIZE)
pub const COMPACT_SIZE: (f64, f64) = (400.0, 180.0);
/// The normal window's minimum size, in points (src/lib/window.ts WINDOW_MIN_SIZE)
pub const WINDOW_MIN_SIZE: (f64, f64) = (460.0, 480.0);
/// Long edge of full screenshots sent to the model (FULL_SCREENSHOT_MAX_EDGE)
pub const FULL_SCREENSHOT_MAX_EDGE: u32 = 1920;

/// The compact card's bounds: anchored to the top-right corner of the normal
/// window, kept inside the display's work area (compactBounds in compact.ts).
pub fn compact_bounds(normal: Rect, work: Rect, size: (f64, f64)) -> Rect {
    let width = size.0.min(work.width);
    let height = size.1.min(work.height);
    let right = normal.x + normal.width;
    let x = (right - width).max(work.x).min(work.x + work.width - width);
    let y = normal.y.max(work.y).min(work.y + work.height - height);
    Rect { x, y, width, height }
}

/// Scale (never up) so the longer edge is at most `max_edge`, keeping the ratio
pub fn fit_within(width: u32, height: u32, max_edge: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= max_edge || longest == 0 {
        return (width, height);
    }
    let ratio = max_edge as f64 / longest as f64;
    ((width as f64 * ratio).round() as u32, (height as f64 * ratio).round() as u32)
}

/// A selection made on the crop overlay (CSS pixels over a `view`-sized page)
/// mapped onto the native-resolution capture, clamped to the image. None when
/// the selection is too small (the crop page ignores clicks under 5 px too).
pub fn crop_region(sel: Rect, view: (f64, f64), image: (u32, u32)) -> Option<(u32, u32, u32, u32)> {
    if sel.width < 5.0 || sel.height < 5.0 || view.0 <= 0.0 || view.1 <= 0.0 {
        return None;
    }
    let sx = image.0 as f64 / view.0;
    let sy = image.1 as f64 / view.1;
    let x = (sel.x * sx).round().clamp(0.0, image.0 as f64) as u32;
    let y = (sel.y * sy).round().clamp(0.0, image.1 as f64) as u32;
    let w = ((sel.width * sx).round() as u32).min(image.0 - x);
    let h = ((sel.height * sy).round() as u32).min(image.1 - y);
    (w > 0 && h > 0).then_some((x, y, w, h))
}

/// Electron accelerator (as stored in settings.shortcuts) → the syntax the
/// global-shortcut plugin parses. None for names it has no key for.
pub fn accelerator_for_plugin(accelerator: &str) -> Option<String> {
    let mut parts = Vec::new();
    for token in accelerator.split('+') {
        let t = match token {
            "" => return None,
            "Return" => "Enter",
            "Meta" => "Super",
            "AltGr" => "Alt",
            "Plus" => "Equal",
            other => other,
        };
        parts.push(t.to_string());
    }
    if parts.is_empty() {
        return None;
    }
    Some(parts.join("+"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn compact_card_sits_at_the_windows_top_right_inside_the_work_area() {
        let work = r(0.0, 25.0, 1440.0, 875.0);
        assert_eq!(compact_bounds(r(860.0, 40.0, 560.0, 760.0), work, COMPACT_SIZE), r(1020.0, 40.0, 400.0, 180.0));
        // Window pushed past the right edge and above the menu bar
        assert_eq!(compact_bounds(r(1200.0, 0.0, 560.0, 760.0), work, COMPACT_SIZE), r(1040.0, 25.0, 400.0, 180.0));
        // Second display to the left (negative x)
        let left = r(-1920.0, 0.0, 1920.0, 1080.0);
        assert_eq!(compact_bounds(r(-1900.0, 100.0, 560.0, 760.0), left, COMPACT_SIZE), r(-1740.0, 100.0, 400.0, 180.0));
    }

    #[test]
    fn screenshots_are_downscaled_not_upscaled() {
        assert_eq!(fit_within(5120, 2880, 1920), (1920, 1080));
        assert_eq!(fit_within(1600, 2560, 1920), (1200, 1920));
        assert_eq!(fit_within(1280, 800, 1920), (1280, 800));
    }

    #[test]
    fn crop_selection_maps_to_native_pixels() {
        // 1440x900 points on a 2x display
        assert_eq!(crop_region(r(100.0, 50.0, 200.0, 100.0), (1440.0, 900.0), (2880, 1800)), Some((200, 100, 400, 200)));
        // Clamped at the image edge
        assert_eq!(crop_region(r(1400.0, 880.0, 100.0, 100.0), (1440.0, 900.0), (2880, 1800)), Some((2800, 1760, 80, 40)));
        assert_eq!(crop_region(r(10.0, 10.0, 3.0, 50.0), (1440.0, 900.0), (2880, 1800)), None);
    }

    #[test]
    fn accelerators_translate_for_the_plugin() {
        assert_eq!(accelerator_for_plugin("CommandOrControl+Shift+G").as_deref(), Some("CommandOrControl+Shift+G"));
        assert_eq!(accelerator_for_plugin("Alt+Return").as_deref(), Some("Alt+Enter"));
        assert_eq!(accelerator_for_plugin("Meta+Plus").as_deref(), Some("Super+Equal"));
        assert_eq!(accelerator_for_plugin("Shift++"), None);
    }
}
