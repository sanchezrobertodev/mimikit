//! On-demand, bounded composites. No original bytes or visibility metadata are changed.
use super::{LIMIT, Source, inspect};
use crate::{AppState, aseprite, err};
use serde::Serialize;
use tauri::{State, ipc::Response};

const MAX_LAYERS: usize = 128;
const MAX_FRAMES: usize = 512;
const MAX_PIXELS: u64 = 8_388_608;
const INVALID: &str = "Cannot inspect layers in this image";

#[derive(Serialize)]
struct Layer {
    name: String,
    visible: bool,
    depth: u16,
    disabled: bool,
}

#[derive(Serialize)]
struct Tag {
    name: String,
    start: u16,
    end: u16,
    direction: u8,
    repeat: u16,
}

#[derive(Default, Serialize)]
pub(crate) struct Sheet {
    width: u32,
    height: u32,
    layers: Vec<Layer>,
    tags: Vec<Tag>,
    durations: Vec<u16>,
    #[serde(skip)]
    flips: Vec<usize>,
    #[serde(skip)]
    cel_pixels: usize,
}

fn word(data: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_le_bytes(data.get(offset..offset + 2)?.try_into().ok()?))
}

fn name(data: &[u8], at: usize) -> Option<(String, usize)> {
    let end = at + 2 + usize::from(word(data, at)?);
    let value = String::from_utf8_lossy(data.get(at + 2..end)?);
    Some((value.chars().take(256).collect(), end))
}

impl Sheet {
    pub(crate) fn layer(&mut self, data: &[u8]) -> Option<bool> {
        if self.layers.len() >= MAX_LAYERS {
            return None;
        }
        let flags = word(data, 0)?;
        let depth = word(data, 4)?;
        let disabled = flags & 64 != 0 || word(data, 2)? > 1;
        let visible = !disabled && ((flags & 1 != 0) ^ self.flips.contains(&self.layers.len()));
        self.layers.push(Layer {
            name: name(data, 16)?.0,
            visible,
            depth,
            disabled,
        });
        Some(visible)
    }

    // Aseprite tag records, including directions and native loop counts.
    // https://github.com/aseprite/aseprite/blob/main/docs/ase-file-specs.md#tags-chunk-0x2018
    pub(crate) fn tags(&mut self, data: &[u8]) -> Option<()> {
        let mut at = 10;
        for _ in 0..word(data, 0)? {
            if self.tags.len() >= 512 {
                return None;
            }
            let start = word(data, at)?;
            let end = word(data, at + 2)?;
            let direction = *data.get(at + 4)?;
            let repeat = word(data, at + 5)?;
            if start > end || usize::from(end) >= self.durations.len() || direction > 3 {
                return None;
            }
            let (name, next) = name(data, at + 17)?;
            self.tags.push(Tag {
                name,
                start,
                end,
                direction,
                repeat,
            });
            at = next;
        }
        Some(())
    }

    pub(crate) fn allow_cel(&mut self, w: usize, h: usize) -> Option<()> {
        self.cel_pixels = self.cel_pixels.checked_add(w.checked_mul(h)?)?;
        (self.cel_pixels <= 24 * 1024 * 1024).then_some(())
    }

    fn dimensions(&mut self, width: u32, height: u32, frames: usize) -> Result<(), String> {
        let pixels = u64::from(width) * u64::from(height);
        if width == 0
            || height == 0
            || width > 8192
            || height > 8192
            || frames == 0
            || frames > MAX_FRAMES
            || pixels * frames as u64 > MAX_PIXELS
        {
            return Err(LIMIT.into());
        }
        self.width = width;
        self.height = height;
        Ok(())
    }
}

fn sprite(b: &[u8], sheet: &mut Sheet) -> Result<Vec<u8>, String> {
    let (w, h) = aseprite::size(b).ok_or(INVALID)?;
    let frames = usize::from(word(b, 6).ok_or(INVALID)?);
    sheet.dimensions(w, h, frames)?;
    sheet.durations = aseprite::durations(b);
    if sheet.durations.len() != frames {
        return Err(INVALID.into());
    }
    let size = w as usize * h as usize * frames * 4;
    let mut rgba = Vec::with_capacity(size);
    aseprite::parse_with_layers(b, frames, Some(sheet), |image| rgba.extend(image.into_raw())).ok_or(INVALID)??;
    if rgba.len() != size {
        return Err(INVALID.into());
    }
    Ok(rgba)
}

fn photoshop(bytes: &[u8], sheet: &mut Sheet) -> Result<Vec<u8>, String> {
    let header = bytes.get(..26).ok_or(INVALID)?;
    if &header[..6] != b"8BPS\0\x01" || header[22..26] != [0, 8, 0, 3] || !matches!(header[12..14], [0, 3] | [0, 4]) {
        return Err(INVALID.into());
    }
    let w = u32::from_be_bytes(header[18..22].try_into().unwrap());
    let h = u32::from_be_bytes(header[14..18].try_into().unwrap());
    sheet.dimensions(w, h, 1)?;
    let psd = psd::Psd::from_bytes(bytes).map_err(err)?;
    let layers = psd.layers();
    if layers.is_empty() {
        return Err(INVALID.into());
    }
    let count = u64::from(w) * u64::from(h);
    if layers.len() > MAX_LAYERS || count * layers.len() as u64 > 64 * 1024 * 1024 {
        return Err(LIMIT.into());
    }
    sheet.durations.push(0);
    for (index, layer) in layers.iter().enumerate() {
        let mut parent = layer.parent_id();
        let mut depth = 0;
        // psd 0.3.5 exposes the raw bit in visible(). PSD bit 1 means hidden.
        // https://github.com/psd-tools/psd-tools/blob/main/src/psd_tools/psd/layer_and_mask.py
        let mut original = !layer.visible();
        while let Some(id) = parent {
            if depth >= 64 {
                return Err(INVALID.into());
            }
            let group = psd.groups().get(&id).ok_or(INVALID)?;
            original &= !group.visible();
            parent = group.parent_id();
            depth += 1;
        }
        let visible = original ^ sheet.flips.contains(&index);
        sheet.layers.push(Layer {
            name: layer.name().chars().take(256).collect(),
            visible,
            disabled: false,
            depth,
        });
    }

    // PsdLayer::rgba is canvas-sized. Blend one at a time in bottom-up order.
    let mut out = vec![0; count as usize * 4];
    for (layer, info) in layers.iter().zip(&sheet.layers).rev() {
        if !info.visible || layer.opacity() == 0 {
            continue;
        }
        let left = layer.layer_left().max(0) as u32;
        let right = layer.layer_right().saturating_add(1).clamp(0, w as i32) as u32;
        let top = layer.layer_top().max(0) as u32;
        let bottom = layer.layer_bottom().saturating_add(1).clamp(0, h as i32) as u32;
        if left >= right || top >= bottom {
            continue;
        }
        let rgba = layer.rgba();
        if rgba.len() != out.len() {
            return Err(INVALID.into());
        }
        for y in top..bottom {
            for x in left..right {
                let i = ((y * w + x) * 4) as usize;
                let source: [u8; 4] = rgba[i..i + 4].try_into().unwrap();
                let alpha = u32::from(source[3]) * u32::from(layer.opacity()) / 255;
                aseprite::over((&mut out[i..i + 4]).try_into().unwrap(), source, alpha);
            }
        }
    }
    Ok(out)
}

fn decode(bytes: &[u8], ext: &str, flips: Vec<usize>) -> Result<Vec<u8>, String> {
    let mut sheet = Sheet {
        flips,
        ..Default::default()
    };
    let pixels = if ext == "psd" {
        photoshop(bytes, &mut sheet)
    } else {
        sprite(bytes, &mut sheet)
    }?;
    if sheet.layers.is_empty() || sheet.flips.iter().any(|index| *index >= sheet.layers.len()) {
        return Err(INVALID.into());
    }
    let info = serde_json::to_vec(&sheet).map_err(err)?;
    let mut output = Vec::with_capacity(info.len() + 4 + pixels.len());
    output.extend((info.len() as u32).to_le_bytes());
    output.extend(info);
    output.extend(pixels);
    Ok(output)
}

#[tauri::command]
pub(crate) async fn inspect_layers(
    state: State<'_, AppState>,
    source: Source,
    flips: Vec<usize>,
) -> Result<Response, String> {
    if flips.len() > MAX_LAYERS {
        return Err(LIMIT.into());
    }
    inspect(&state, source, &["psd", "ase", "aseprite"], move |bytes, ext| {
        std::panic::catch_unwind(|| decode(bytes, ext, flips)).map_err(|_| INVALID.to_string())?
    })
    .await
    .map(Response::new)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::aseprite::tests::{animation, cel, layer, linked};

    #[test]
    fn sprite_tags_frames_and_temporary_visibility() {
        let mut tags = vec![
            1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 0,
        ];
        tags.extend(b"Walk");
        let mut tag = ((tags.len() + 6) as u32).to_le_bytes().to_vec();
        tag.extend(0x2018u16.to_le_bytes());
        tag.extend(tags);
        let start = [
            layer(1, 0, 0, 255),
            layer(1, 0, 0, 255),
            cel(0, 0, 0, 1, 1, &[255, 0, 0, 255], false),
            cel(1, 0, 0, 1, 1, &[0, 0, 255, 255], true),
            tag,
        ];
        let data = animation(1, 1, 32, 0, &[(&start, 80), (&[linked(0, 0, 0, 0)], 120)]);
        let mut info = Sheet::default();
        assert_eq!(sprite(&data, &mut info).unwrap(), [0, 0, 255, 255, 255, 0, 0, 255]);
        assert_eq!(info.layers.len(), 2);
        assert_eq!(info.durations, [80, 120]);
        assert_eq!(info.tags[0].name, "Walk");
        assert_eq!(info.tags[0].direction, 2);
        assert_eq!(info.tags[0].repeat, 3);
        let mut hidden = Sheet {
            flips: vec![1],
            ..Default::default()
        };
        assert_eq!(sprite(&data, &mut hidden).unwrap(), [255, 0, 0, 255, 255, 0, 0, 255]);
        assert!(decode(&data[..data.len() - 1], "ase", vec![]).is_err());
        assert!(decode(&data, "ase", vec![3]).is_err());
    }

    // Two one-pixel RGB layers, encoded as raw channels, with a blue composite.
    fn two_layers() -> Vec<u8> {
        fn block(bytes: &[u8]) -> Vec<u8> {
            let mut out = (bytes.len() as u32).to_be_bytes().to_vec();
            out.extend(bytes);
            out
        }
        let mut bytes = b"8BPS\0\x01".to_vec();
        bytes.extend([0; 6]);
        bytes.extend([0, 3, 0, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 3]);
        bytes.extend([0; 8]);
        let mut records = vec![0, 2];
        for title in *b"RB" {
            records.extend([0; 8]);
            records.extend([0, 0, 0, 1, 0, 0, 0, 1, 0, 3]);
            for channel in 0..3 {
                records.extend([0, channel, 0, 0, 0, 3]);
            }
            records.extend(b"8BIMnorm");
            records.extend([255, 0, 0, 0, 0, 0, 0, 12]);
            records.extend([0; 8]);
            records.extend([1, title, 0, 0]);
        }
        for value in [255, 0, 0, 0, 0, 255] {
            records.extend([0, 0, value]);
        }
        let mut mask = block(&records);
        mask.extend([0; 4]);
        bytes.extend(block(&mask));
        bytes.extend([0, 0, 0, 0, 255]);
        bytes
    }

    #[test]
    fn layered_psd_toggles_restore_the_composite() {
        let data = two_layers();
        let mut sheet = Sheet::default();
        assert_eq!(photoshop(&data, &mut sheet).unwrap(), [0, 0, 255, 255]);
        assert_eq!(sheet.layers[0].name, "B");
        let mut hidden = Sheet {
            flips: vec![0],
            ..Default::default()
        };
        assert_eq!(photoshop(&data, &mut hidden).unwrap(), [255, 0, 0, 255]);
        assert_eq!(photoshop(&data, &mut Sheet::default()).unwrap(), [0, 0, 255, 255]);
        assert_eq!(data, two_layers());
        assert!(decode(&data[..20], "psd", vec![]).is_err());
    }
}
