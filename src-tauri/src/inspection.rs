//! Read-only inspections of the selected source. No scan, external process or cache writes.
use crate::{AppState, Asset, err, preview_cache::Source, scan, storage};
use image::{ImageFormat, ImageReader, Limits};
use notify_debouncer_full::file_id::get_file_id;
use std::{
    fs,
    io::{Cursor, Read},
    path::Path,
};
use tauri::{State, ipc::Response};

pub(crate) mod layers;

const CHANGED: &str = "Preview source changed";
const LIMIT: &str = "Image exceeds inspection limits";
const MAX_INPUT: u64 = 96 << 20;
static SLOT: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

fn read(a: &Asset) -> Result<Vec<u8>, String> {
    let path = Path::new(&a.path);
    storage::directory(path.parent().ok_or(CHANGED)?)?;
    let m = fs::symlink_metadata(path).map_err(err)?;
    if storage::linked(&m) || !m.is_file() || !scan::matches_stamp(path, a.size, a.mtime) {
        return Err(CHANGED.into());
    }
    if m.len() > MAX_INPUT {
        return Err(LIMIT.into());
    }
    let id = get_file_id(path).map_err(err)?;
    let mut bytes = Vec::with_capacity(m.len() as usize);
    fs::File::open(path)
        .map_err(err)?
        .take(m.len() + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() as u64 != m.len()
        || !scan::matches_stamp(path, a.size, a.mtime)
        || id != get_file_id(path).map_err(err)?
    {
        return Err(CHANGED.into());
    }
    Ok(bytes)
}

async fn inspect<T: Send + 'static>(
    state: &AppState,
    source: Source,
    supported: &[&str],
    decode: impl FnOnce(&[u8], &str) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let permit = SLOT.acquire().await.map_err(err)?;
    let asset = source.current(state)?;
    if !supported.contains(&asset.ext.as_str()) {
        return Err("Unsupported image type".into());
    }
    let result = tauri::async_runtime::spawn_blocking(move || {
        let _permit = permit;
        let bytes = read(&asset)?;
        let image = decode(&bytes, &asset.ext)?;
        if !scan::matches_stamp(Path::new(&asset.path), asset.size, asset.mtime) {
            return Err(CHANGED.into());
        }
        Ok(image)
    })
    .await
    .map_err(err)?;
    source.current(state)?;
    result
}

#[tauri::command]
pub(crate) async fn environment_pixels(state: State<'_, AppState>, source: Source) -> Result<Response, String> {
    inspect(&state, source, &["exr", "hdr"], environment)
        .await
        .map(Response::new)
}

/// Send a bounded linear-light RGBA surface once. Exposure and rotation stay in the viewer.
fn environment(bytes: &[u8], ext: &str) -> Result<Vec<u8>, String> {
    let format = if ext == "hdr" {
        ImageFormat::Hdr
    } else {
        ImageFormat::OpenExr
    };
    let reader = || ImageReader::with_format(Cursor::new(bytes), format);
    let (w, h) = reader().into_dimensions().map_err(err)?;
    if w == 0 || h == 0 || w > 16384 || h > 16384 || u64::from(w) * u64::from(h) > 16_777_216 {
        return Err(LIMIT.into());
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(256 << 20);
    let mut reader = reader();
    reader.limits(limits);
    let image = reader.decode().map_err(err)?;
    let rgba = if w > 1536 || h > 1024 {
        image
            .resize(1536, 1024, image::imageops::FilterType::Nearest)
            .into_rgba32f()
    } else {
        image.into_rgba32f()
    };
    let mut out = Vec::with_capacity(8 + rgba.as_raw().len() * 4);
    out.extend(rgba.width().to_le_bytes());
    out.extend(rgba.height().to_le_bytes());
    for channel in rgba.into_raw() {
        let value = if channel.is_finite() { channel.max(0.0) } else { 0.0 };
        out.extend(value.to_le_bytes());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linear_highlights_survive_and_oversize_headers_are_rejected() {
        let mut hdr = vec![];
        image::codecs::hdr::HdrEncoder::new(&mut hdr)
            .encode(&[image::Rgb([4.0, 1.0, 0.5]); 8], 8, 1)
            .unwrap();
        let pixels = environment(&hdr, "hdr").unwrap();
        assert_eq!(pixels.len(), 8 + 8 * 16);
        assert_eq!(f32::from_le_bytes(pixels[8..12].try_into().unwrap()), 4.0);
        assert_eq!(f32::from_le_bytes(pixels[20..24].try_into().unwrap()), 1.0);
        assert!(environment(b"broken", "exr").is_err());
        assert!(environment(b"#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 4096 +X 16384\n", "hdr").is_err());
    }

    #[test]
    fn exr_is_read_without_clipping_or_upscaling() {
        let img = image::Rgba32FImage::from_fn(3, 1, |x, _| image::Rgba([0.25, 8.0, 0.5, x as f32 * 0.5]));
        let mut bytes = Cursor::new(vec![]);
        img.write_to(&mut bytes, ImageFormat::OpenExr).unwrap();
        let pixels = environment(bytes.get_ref(), "exr").unwrap();
        assert_eq!(pixels.len(), 8 + 3 * 16);
        assert_eq!(f32::from_le_bytes(pixels[12..16].try_into().unwrap()), 8.0);
        for (sample, alpha) in pixels[8..].as_chunks::<16>().0.iter().zip([0.0, 0.5, 1.0]) {
            assert_eq!(f32::from_le_bytes(sample[12..16].try_into().unwrap()), alpha);
        }
    }
}
