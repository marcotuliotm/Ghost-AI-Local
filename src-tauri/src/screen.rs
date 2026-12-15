//! Screenshots: capture the display under the pointer, then encode the full
//! image (downscaled for the model), a JPEG preview for the crop overlay, or a
//! crop cut from the native-resolution capture.

use base64::Engine as _;
use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, DynamicImage, ImageFormat, RgbaImage};

use crate::geometry::{crop_region, fit_within, Rect, FULL_SCREENSHOT_MAX_EDGE};

pub struct Screenshot {
    /// Native-resolution pixels
    pub image: RgbaImage,
    /// The display's size in points (what the crop overlay's page measures)
    pub view: (f64, f64),
    /// The display's top-left corner in global points
    pub origin: (f64, f64),
}

/// The display under the pointer, without this app's windows
pub fn capture() -> Result<Screenshot, String> {
    #[cfg(target_os = "macos")]
    {
        let shot = crate::macos::capture_display_under_pointer()?;
        let image = RgbaImage::from_raw(shot.width, shot.height, shot.rgba).ok_or("Screenshot failed: bad image data")?;
        let (x, y, w, h) = shot.frame;
        Ok(Screenshot { image, view: (w, h), origin: (x, y) })
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Only macOS is supported. A PNG named here stands in for the screen,
        // so the crop flow can be exercised on other systems.
        let path = std::env::var_os("GHOST_TEST_SCREENSHOT").ok_or("Screenshots are only available on macOS.")?;
        let image = image::open(path).map_err(|e| e.to_string())?.to_rgba8();
        let view = (image.width() as f64, image.height() as f64);
        Ok(Screenshot { image, view, origin: (0.0, 0.0) })
    }
}

fn png_data_url(image: &RgbaImage) -> Result<String, String> {
    let mut out = std::io::Cursor::new(Vec::new());
    image.write_to(&mut out, ImageFormat::Png).map_err(|e| e.to_string())?;
    Ok(format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(out.into_inner())))
}

/// The whole display for the model, long edge at most 1920 px
pub fn full_data_url(shot: &Screenshot) -> Result<String, String> {
    let (w, h) = fit_within(shot.image.width(), shot.image.height(), FULL_SCREENSHOT_MAX_EDGE);
    if (w, h) == shot.image.dimensions() {
        return png_data_url(&shot.image);
    }
    png_data_url(&image::imageops::resize(&shot.image, w, h, FilterType::Lanczos3))
}

/// Background of the crop overlay: a JPEG keeps a Retina capture small
pub fn preview_data_url(shot: &Screenshot) -> Result<String, String> {
    let rgb = DynamicImage::ImageRgba8(shot.image.clone()).to_rgb8();
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 85).encode_image(&rgb).map_err(|e| e.to_string())?;
    Ok(format!("data:image/jpeg;base64,{}", base64::engine::general_purpose::STANDARD.encode(out)))
}

/// The selected region (CSS pixels over a `view`-sized page), cut at native resolution
pub fn crop_data_url(shot: &Screenshot, sel: Rect, view: (f64, f64)) -> Result<Option<String>, String> {
    let Some((x, y, w, h)) = crop_region(sel, view, shot.image.dimensions()) else { return Ok(None) };
    let cropped = image::imageops::crop_imm(&shot.image, x, y, w, h).to_image();
    png_data_url(&cropped).map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shot(w: u32, h: u32) -> Screenshot {
        let image = RgbaImage::from_fn(w, h, |x, _| image::Rgba([(x % 256) as u8, 0, 0, 255]));
        Screenshot { image, view: (w as f64 / 2.0, h as f64 / 2.0), origin: (0.0, 0.0) }
    }

    fn decode(url: &str) -> DynamicImage {
        let b64 = url.split_once(',').unwrap().1;
        image::load_from_memory(&base64::engine::general_purpose::STANDARD.decode(b64).unwrap()).unwrap()
    }

    #[test]
    fn full_screenshot_is_downscaled_png() {
        let url = full_data_url(&shot(3840, 2160)).unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
        let img = decode(&url);
        assert_eq!((img.width(), img.height()), (1920, 1080));
    }

    #[test]
    fn crop_is_cut_at_native_resolution() {
        let s = shot(400, 200); // 200x100 points at 2x
        let url = crop_data_url(&s, Rect { x: 10.0, y: 10.0, width: 50.0, height: 20.0 }, s.view).unwrap().unwrap();
        let img = decode(&url).to_rgba8();
        assert_eq!(img.dimensions(), (100, 40));
        assert_eq!(img.get_pixel(0, 0)[0], 20); // starts at native x = 20
        assert!(crop_data_url(&s, Rect { x: 0.0, y: 0.0, width: 2.0, height: 2.0 }, s.view).unwrap().is_none());
    }

    #[test]
    fn preview_is_jpeg() {
        assert!(preview_data_url(&shot(64, 32)).unwrap().starts_with("data:image/jpeg;base64,"));
    }
}
