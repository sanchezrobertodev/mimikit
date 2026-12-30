//! The preview picture Blender saves in each .blend file (its `TEST` block), for the thumbnail and the side panel.
//! Only the start of the file is read: the preview comes right after the header and the `REND` block.

use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;

use image::RgbaImage;

pub(crate) mod workbench;

/// Largest preview read; Blender saves 128×128.
const MAX_SIDE: u32 = 1024;
const NO_PREVIEW: &str = "This .blend file has no saved preview.";

fn source(path: &Path) -> Result<impl Read, String> {
    let mut f = BufReader::new(std::fs::File::open(path).map_err(|e| e.to_string())?);
    let head = f.fill_buf().map_err(|e| e.to_string())?;
    let src: Box<dyn Read> = if head.starts_with(&[0x28, 0xB5, 0x2F, 0xFD]) {
        // Blender 3.0+ compresses with zstd, in frames of about 1 MiB: the preview is in the first.
        // shortcut: reads the first frame only; read on through the next ones if a file's preview ever spans two.
        Box::new(ruzstd::decoding::StreamingDecoder::new(f).map_err(|e| e.to_string())?)
    } else if head.starts_with(&[0x1F, 0x8B]) {
        Box::new(flate2::bufread::GzDecoder::new(f)) // Blender 2.x compressed with gzip
    } else {
        Box::new(f)
    };
    // Bound even malformed or compressed files that repeat REND indefinitely.
    Ok(src.take(8 * 1024 * 1024))
}

pub fn preview(path: &Path) -> Result<RgbaImage, String> {
    read_preview(source(path)?).map_err(|e| match e.kind() {
        io::ErrorKind::NotFound | io::ErrorKind::UnexpectedEof => NO_PREVIEW.into(),
        _ => e.to_string(),
    })
}

fn bad(why: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, why)
}

fn header(mut r: impl Read) -> io::Result<(bool, usize, u16)> {
    let mut h = [0u8; 12];
    r.read_exact(&mut h)?;
    if &h[..7] != b"BLENDER" {
        return Err(bad("Not a .blend file"));
    }
    // Blender 5.0+ writes "BLENDER17-01v0500": the header's length, then 32-byte block headers with 64-bit lengths.
    // Before, "BLENDER-v402": 8-byte ('-') or 4-byte ('_') pointers, so 24- or 20-byte block headers.
    let (little, bhead, digits) = if h[7].is_ascii_digit() && h[8].is_ascii_digit() {
        let len = usize::from(h[7] - b'0') * 10 + usize::from(h[8] - b'0');
        let mut rest = vec![
            0;
            len.checked_sub(12)
                .filter(|n| *n > 0)
                .ok_or_else(|| bad("Bad .blend header"))?
        ];
        r.read_exact(&mut rest)?;
        (rest[0] == b'v', 32, rest[1..].to_vec())
    } else {
        (h[8] == b'v', if h[7] == b'-' { 24 } else { 20 }, h[9..].to_vec())
    };
    let version = std::str::from_utf8(&digits)
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| bad("Bad .blend version"))?;
    Ok((little, bhead, version))
}

fn read_preview(mut r: impl Read) -> io::Result<RgbaImage> {
    let (little, bhead, _) = header(&mut r)?;
    let int = |b: &[u8]| {
        let b = b.try_into().unwrap();
        if little {
            i32::from_le_bytes(b)
        } else {
            i32::from_be_bytes(b)
        }
    };
    let mut head = vec![0u8; bhead];
    loop {
        r.read_exact(&mut head)?;
        let len = if bhead == 32 {
            let b = head[16..24].try_into().unwrap();
            if little {
                i64::from_le_bytes(b)
            } else {
                i64::from_be_bytes(b)
            }
        } else {
            i64::from(int(&head[4..8]))
        };
        let len = u64::try_from(len).map_err(|_| bad("Bad .blend block"))?;
        match &head[..4] {
            b"REND" => {
                if io::copy(&mut (&mut r).take(len), &mut io::sink())? != len {
                    return Err(io::ErrorKind::UnexpectedEof.into());
                }
            }
            b"TEST" => {
                let mut size = [0u8; 8];
                r.read_exact(&mut size)?;
                let (w, h) = (int(&size[..4]), int(&size[4..]));
                let (w, h) = (w.try_into().unwrap_or(0u32), h.try_into().unwrap_or(0u32));
                if w == 0 || h == 0 || w > MAX_SIDE || h > MAX_SIDE || len != 8 + u64::from(w * h * 4) {
                    return Err(bad("Bad .blend preview"));
                }
                let mut px = vec![0; (w * h * 4) as usize];
                r.read_exact(&mut px)?;
                let mut img = RgbaImage::from_raw(w, h, px).unwrap();
                image::imageops::flip_vertical_in_place(&mut img); // stored bottom row first
                return Ok(img);
            }
            // The preview would have come by now.
            _ => return Err(io::ErrorKind::NotFound.into()),
        }
    }
}

#[derive(serde::Serialize)]
pub(crate) struct Info {
    version: String,
    related: Vec<crate::Asset>,
    workbench: Option<workbench::Status>,
}

fn related(conn: &rusqlite::Connection, id: i64, stem: &str) -> rusqlite::Result<Vec<crate::Asset>> {
    // A folder is not proof of pack membership. Limit each category independently
    // so a texture-heavy pack cannot crowd out its exports or documentation.
    let mut stmt = conn.prepare(
        "WITH peers AS (
           SELECT DISTINCT member.asset_id AS id FROM pack_assets source
           JOIN pack_assets member USING(pack_id)
           WHERE source.asset_id=?1 AND member.asset_id<>?1
         ), ranked AS (
           SELECT a.id, a.rel_path, ROW_NUMBER() OVER (
             PARTITION BY CASE WHEN a.ext='glb' THEN 'export' WHEN a.ext IN ('mat','mtl') THEN 'material'
                 WHEN a.ext IN ('blend','psd','fbx','obj') THEN 'source' ELSE a.kind END
             ORDER BY lower(substr(a.name,1,length(?2)))=lower(?2) DESC, a.rel_path, a.id
           ) AS position
           FROM peers JOIN available_assets a USING(id)
           WHERE a.ext IN ('glb','blend','obj','fbx','mat','mtl','psd','txt','md','markdown') OR a.kind='image'
         ) SELECT id FROM ranked WHERE position<=6 ORDER BY position,rel_path",
    )?;
    let ids = stmt
        .query_map(rusqlite::params![id, stem], |r| r.get(0))?
        .collect::<rusqlite::Result<Vec<i64>>>()?;
    let mut items = crate::db::assets(conn, Some(&ids))?;
    items.sort_by_key(|a| ids.iter().position(|id| *id == a.id));
    Ok(items)
}

#[tauri::command(async)]
pub(crate) fn blend_info(state: tauri::State<'_, crate::AppState>, id: i64) -> Result<Info, String> {
    let a = crate::asset(&state, id)?;
    if a.ext != "blend" {
        return Err("type".into());
    }
    crate::document::check(&state, &a)?;
    let (_, _, version) = header(source(Path::new(&a.path))?).map_err(crate::err)?;
    let stem = a.name.rsplit_once('.').map_or(a.name.as_str(), |(s, _)| s);
    let related = crate::with_db(&state, |c| related(c, id, stem))?;
    Ok(Info {
        version: format!("{}.{}", version / 100, version % 100),
        related,
        workbench: workbench::status(&state, &a),
    })
}

#[tauri::command(async)]
pub(crate) fn blend_companion(
    state: tauri::State<'_, crate::AppState>,
    id: i64,
    other: i64,
) -> Result<crate::Asset, String> {
    let a = crate::asset(&state, id)?;
    if a.ext != "blend" {
        return Err("type".into());
    }
    crate::document::check(&state, &a)?;
    let target = crate::with_db(&state, |conn| {
        conn.query_row(
            "SELECT 1 FROM pack_assets a JOIN pack_assets b USING(pack_id)
            WHERE a.asset_id=?1 AND b.asset_id=?2 AND a.asset_id<>b.asset_id LIMIT 1",
            rusqlite::params![id, other],
            |_| Ok(()),
        )?;
        crate::db::assets(conn, Some(&[other]))?
            .pop()
            .ok_or(rusqlite::Error::QueryReturnedNoRows)
    })?;
    crate::document::check(&state, &target)?;
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    /// A block: a 24-byte (Blender 2.5–4.x, 64-bit) or 32-byte (5.0+) header, then `data`.
    fn block(large: bool, code: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let mut b = code.to_vec();
        if large {
            b.extend_from_slice(&0u32.to_le_bytes()); // SDNA index
            b.extend_from_slice(&0u64.to_le_bytes()); // old pointer
            b.extend_from_slice(&(data.len() as u64).to_le_bytes());
            b.extend_from_slice(&1u64.to_le_bytes());
        } else {
            b.extend_from_slice(&(data.len() as u32).to_le_bytes());
            b.extend_from_slice(&0u64.to_le_bytes());
            b.extend_from_slice(&[0; 8]); // SDNA index, count
        }
        b.extend_from_slice(data);
        b
    }

    /// A .blend with a 2×2 preview whose bottom row (stored first) is red and top row blue, unless `preview` is false.
    fn blend(large: bool, preview: bool) -> Vec<u8> {
        let mut f = if large {
            b"BLENDER17-01v0502".to_vec()
        } else {
            b"BLENDER-v402".to_vec()
        };
        f.extend(block(large, b"REND", &[7; 72]));
        if preview {
            let mut t = [2u32.to_le_bytes(), 2u32.to_le_bytes()].concat();
            t.extend([255, 0, 0, 255].repeat(2));
            t.extend([0, 0, 255, 255].repeat(2));
            f.extend(block(large, b"TEST", &t));
        }
        f.extend(block(large, b"GLOB", &[0; 16]));
        f.extend(block(large, b"ENDB", &[]));
        f
    }

    #[test]
    fn header_survives_missing_preview_and_related_files_require_shared_pack() {
        assert_eq!(header(&blend(false, false)[..]).unwrap().2, 402);
        assert_eq!(header(&blend(true, false)[..]).unwrap().2, 502);
        assert!(header(&b"BLENDER-vBAD"[..]).is_err());
        let conn = crate::db::open_memory();
        conn.execute_batch("
            INSERT INTO roots(path) VALUES ('/r');
            INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime) VALUES
              (1,'tile.blend','tile.blend','blend','model',1,0),
              (1,'a/tile.glb','tile.glb','glb','model',1,0),
              (1,'b/tile.glb','tile.glb','glb','model',1,0),
              (1,'c/tile.glb','tile.glb','glb','model',1,0),
              (1,'README.md','README.md','md','text',1,0);
            INSERT INTO packs(title,creator,source_url,version,folder) VALUES ('Pack','','','',''), ('Other','','','','');
            INSERT INTO pack_assets VALUES (1,1),(1,2),(1,3),(1,5),(2,4);
        ").unwrap();
        let mut ids: Vec<_> = related(&conn, 1, "tile").unwrap().iter().map(|a| a.id).collect();
        ids.sort_unstable();
        assert_eq!(ids, [2, 3, 5]);
    }

    fn check(path: &Path) {
        let img = preview(path).unwrap();
        assert_eq!(img.dimensions(), (2, 2));
        assert_eq!(img.get_pixel(0, 0).0, [0, 0, 255, 255], "top row first");
        assert_eq!(img.get_pixel(1, 1).0, [255, 0, 0, 255]);
    }

    #[test]
    fn reads_previews_of_each_header_and_compression() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.blend");
        for large in [false, true] {
            std::fs::write(&p, blend(large, true)).unwrap();
            check(&p);
            // Blender 2.x: gzip.
            let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
            gz.write_all(&blend(large, true)).unwrap();
            std::fs::write(&p, gz.finish().unwrap()).unwrap();
            check(&p);
        }
        // Blender 3.0+: zstd. A stored (uncompressed) zstd frame, written by hand: magic, a frame header of one segment
        // with a 4-byte content size, then one raw last block.
        let raw = blend(true, true);
        let mut z = vec![0x28, 0xB5, 0x2F, 0xFD, 0b1010_0000];
        z.extend_from_slice(&(raw.len() as u32).to_le_bytes());
        z.extend_from_slice(&((raw.len() as u32) << 3 | 1).to_le_bytes()[..3]);
        z.extend_from_slice(&raw);
        std::fs::write(&p, z).unwrap();
        check(&p);
    }

    #[test]
    fn files_without_a_preview_have_none() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("a.blend");
        std::fs::write(&p, blend(true, false)).unwrap();
        assert_eq!(preview(&p).unwrap_err(), NO_PREVIEW);
        let mut cut = blend(false, true);
        cut.truncate(100);
        std::fs::write(&p, cut).unwrap();
        assert_eq!(preview(&p).unwrap_err(), NO_PREVIEW);
        std::fs::write(&p, b"not a blend file").unwrap();
        assert!(preview(&p).is_err());
    }
}
