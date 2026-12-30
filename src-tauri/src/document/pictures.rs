//! An HTML URL is a catalog lookup key only. The page receives raster data,
//! never an asset URL, a path, or access to another directory.
use crate::{AppState, Asset, TEXT_LIMIT, db, err, preview_cache::Source, storage, with_db};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{
    DynamicImage, ImageDecoder, ImageFormat, Limits,
    codecs::{jpeg, png, webp},
};
use percent_encoding::percent_decode_str;
use rusqlite::Connection;
use std::{
    fs::File,
    io::{Cursor, Read},
    path::Path,
    sync::Mutex,
    time::UNIX_EPOCH,
};
use tauri::{AppHandle, Manager, State, Url};

const MAX_FILE: i64 = 8 << 20;
const MAX_BYTES: i64 = 12 << 20;
const MAX_PIXELS: u64 = 16_000_000;

// Resolve URL semantics, including a trailing slash on <base>, before comparing
// path components. Reject network paths and encoded delimiters before the URL
// parser can normalize them or to_file_path() can turn them into separators.
fn resolve(root: &Path, origin: &Url, raw: &str) -> Option<Url> {
    let path = raw.split(['?', '#']).next()?;
    if raw.len() > 4096
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
        || path.is_empty()
        || path.starts_with("//")
        || path.contains(['\\', '|'])
    {
        return None;
    }
    let local = if path.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
        path[5..].strip_prefix("///")?
    } else {
        path.trim_start_matches('/')
    };
    if local.starts_with('/') || local.contains("//") {
        return None;
    }
    for part in path.split('/').filter(|p| p.contains('%')) {
        if part
            .split('%')
            .skip(1)
            .any(|s| !s.get(..2).is_some_and(|hex| hex.bytes().all(|b| b.is_ascii_hexdigit())))
        {
            return None;
        }
        let name = percent_decode_str(part).decode_utf8().ok()?;
        if matches!(&*name, "." | "..") || name.contains(['/', '\\', ':']) || name.chars().any(char::is_control) {
            return None;
        }
    }
    let url = origin.join(raw).ok()?;
    if url.scheme() != "file" || url.has_host() || !url.to_file_path().ok()?.starts_with(root) {
        return None;
    }
    Some(url)
}

fn valid_path(rel: &str) -> bool {
    !rel.is_empty()
        && rel.len() <= 4096
        && rel.split('/').all(|s| {
            !s.is_empty() && !s.ends_with([' ', '.']) && !s.contains(['\\', ':']) && !s.chars().any(char::is_control)
        })
}

// Keep each directory pinned until the leaf is open. A preliminary path check
// alone would leave room for a directory to be replaced with a junction or link.
#[cfg(windows)]
fn open(path: &Path) -> Option<File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::*;
    let mut pins = Vec::new();
    for parent in path.parent()?.ancestors().collect::<Vec<_>>().into_iter().rev() {
        let dir = File::options()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(parent)
            .ok()?;
        let m = dir.metadata().ok()?;
        if !m.is_dir() || storage::linked(&m) {
            return None;
        }
        pins.push(dir);
    }
    File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()
}

#[cfg(unix)]
fn open(path: &Path) -> Option<File> {
    use rustix::fs::{Mode, OFlags, openat};
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK;
    let mut dir = File::open("/").ok()?;
    for parent in path.parent()?.iter().skip(1) {
        dir = openat(&dir, parent, flags | OFlags::DIRECTORY, Mode::empty())
            .ok()?
            .into();
    }
    Some(openat(&dir, path.file_name()?, flags, Mode::empty()).ok()?.into())
}

fn current(file: &File, size: i64, mtime: i64) -> bool {
    file.metadata().is_ok_and(|m| {
        m.is_file()
            && !storage::linked(&m)
            && m.len() as i64 == size
            && m.modified()
                .ok()
                .and_then(|v| v.duration_since(UNIX_EPOCH).ok())
                .is_some_and(|d| d.as_millis() as i64 == mtime)
    })
}

#[derive(PartialEq)]
struct Picture {
    id: i64,
    ext: String,
    size: i64,
    mtime: i64,
    stamp: i64,
}

fn lookup(db: &Mutex<Connection>, root_id: i64, rel: &str) -> Option<Picture> {
    let conn = db.lock().ok()?;
    let mut stmt = conn
        .prepare_cached(
            "SELECT id, ext, size, mtime, cache_stamp FROM available_assets
         WHERE root_id = ?1 AND rel_path = ?2 AND kind = 'image'",
        )
        .ok()?;
    stmt.query_row((root_id, rel), |row| {
        Ok(Picture {
            id: row.get(0)?,
            ext: row.get(1)?,
            size: row.get(2)?,
            mtime: row.get(3)?,
            stamp: row.get(4)?,
        })
    })
    .ok()
}

struct Budget {
    bytes: i64,
    pixels: u64,
    small_bytes: usize,
}

impl Budget {
    fn read(&mut self, path: &Path, pic: &Picture, small: bool) -> Option<String> {
        let format = match pic.ext.as_str() {
            "png" => ImageFormat::Png,
            "jpg" | "jpeg" => ImageFormat::Jpeg,
            "webp" => ImageFormat::WebP,
            _ => return None,
        };
        if !(1..=MAX_FILE.min(self.bytes)).contains(&pic.size) || self.pixels == 0 {
            return None;
        }
        let mut file = open(path)?;
        if !current(&file, pic.size, pic.mtime) {
            return None;
        }
        self.bytes -= pic.size;
        let mut bytes = Vec::with_capacity(pic.size as usize);
        (&mut file).take(pic.size as u64 + 1).read_to_end(&mut bytes).ok()?;
        if bytes.len() as i64 != pic.size
            || !current(&file, pic.size, pic.mtime)
            || image::guess_format(&bytes).ok()? != format
        {
            return None;
        }
        // Full view keeps the original pixels. Probe the actual image, not the
        // filename or dimensions recorded during a potentially much older scan.
        let mut limits = Limits::default();
        limits.max_image_width = Some(8192);
        limits.max_image_height = Some(8192);
        limits.max_alloc = Some(64 << 20);
        let input = Cursor::new(&bytes);
        let mut decoder: Box<dyn ImageDecoder + '_> = match format {
            ImageFormat::Png => {
                let d = png::PngDecoder::with_limits(input, limits.clone()).ok()?;
                if d.is_apng().ok()? {
                    return None;
                }
                Box::new(d)
            }
            ImageFormat::WebP => {
                let d = webp::WebPDecoder::new(input).ok()?;
                if d.has_animation() {
                    return None;
                }
                Box::new(d)
            }
            _ => Box::new(jpeg::JpegDecoder::new(input).ok()?),
        };
        decoder.set_limits(limits).ok()?;
        let (w, h) = decoder.dimensions();
        let pixels = u64::from(w) * u64::from(h);
        if !(1..=MAX_PIXELS.min(self.pixels)).contains(&pixels) || decoder.total_bytes() > 64 << 20 {
            return None;
        }
        self.pixels -= pixels;
        if small {
            let img = DynamicImage::from_decoder(decoder).ok()?;
            let thumb = img.resize(192, 192, image::imageops::FilterType::Nearest).into_rgb8();
            let mut jpg = Vec::new();
            jpeg::JpegEncoder::new_with_quality(&mut jpg, 75)
                .encode_image(&thumb)
                .ok()?;
            self.small_bytes = self.small_bytes.checked_sub(jpg.len())?;
            Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(jpg)))
        } else {
            let mut uri = format!("data:{};base64,", format.to_mime_type());
            STANDARD.encode_string(&bytes, &mut uri);
            Some(uri)
        }
    }
}

#[derive(serde::Serialize)]
pub(crate) struct Pictures {
    images: Vec<Option<String>>,
    paths: Vec<String>,
}

fn pictures(
    db: &Mutex<Connection>,
    root: &Path,
    doc: &Asset,
    base: Option<&str>,
    refs: &[String],
    small: bool,
) -> Result<Pictures, String> {
    let base_dir = Url::from_directory_path(root).map_err(|_| "changed")?;
    if base_dir.has_host()
        || root.components().any(|c| c == std::path::Component::ParentDir)
        || !valid_path(&doc.rel_path)
        || Path::new(&doc.path) != root.join(&doc.rel_path)
    {
        return Err("changed".into());
    }
    let unchanged = || open(Path::new(&doc.path)).is_some_and(|f| current(&f, doc.size, doc.mtime));
    if !unchanged() {
        return Err("changed".into());
    }
    let scope = base_dir.to_file_path().map_err(|_| "changed")?;
    let origin = Url::from_file_path(&doc.path).map_err(|_| "changed")?;
    let base = match base {
        Some(raw) if !raw.is_empty() => resolve(&scope, &origin, raw),
        _ => Some(origin),
    };
    let mut budget = Budget {
        bytes: MAX_BYTES,
        pixels: 2 * MAX_PIXELS,
        small_bytes: 256 << 10,
    };
    let mut paths = Vec::new();
    let picture = |raw: &String| {
        let url = resolve(&scope, base.as_ref()?, raw)?;
        if url.path().ends_with('/') {
            return None;
        }
        let path = url.to_file_path().ok()?;
        let rel = path
            .strip_prefix(&scope)
            .ok()?
            .to_str()?
            .replace(std::path::MAIN_SEPARATOR, "/");
        if !valid_path(&rel) {
            return None;
        }
        let pic = lookup(db, doc.root_id, &rel)?;
        let data = budget.read(&root.join(&rel), &pic, small)?;
        if lookup(db, doc.root_id, &rel)? != pic {
            return None;
        }
        if small {
            paths.push(rel);
        }
        Some(data)
    };
    let images = refs.iter().map(picture).collect();
    if !unchanged() {
        return Err("changed".into());
    }
    Ok(Pictures { images, paths })
}

#[tauri::command]
pub(crate) async fn html_images(
    app: AppHandle,
    state: State<'_, AppState>,
    source: Source,
    base: Option<String>,
    refs: Vec<String>,
    small: bool,
) -> Result<Pictures, String> {
    let max_refs = if small { 6 } else { 24 };
    if refs.len() > max_refs {
        return Err("limit".into());
    }
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let doc = source.current(&state)?;
        if !matches!(doc.ext.as_str(), "html" | "htm") || !(1..=TEXT_LIMIT as i64).contains(&doc.size) {
            return Err("type".into());
        }
        let root = with_db(&state, |conn| db::root(conn, doc.root_id))?;
        let images = pictures(&state.db, Path::new(&root.path), &doc, base.as_deref(), &refs, small)?;
        source.current(&state)?;
        Ok(images)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn board_resolves_only_indexed_rasters_in_its_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap().join("Test library");
        let folder = root.join("review images");
        let board = root.join("docs").join("board.htm");
        let image = folder.join("turn 01.png");
        fs::create_dir_all(&folder).unwrap();
        fs::create_dir(board.parent().unwrap()).unwrap();
        fs::write(&board, "<img>").unwrap();
        image::RgbaImage::new(256, 128).save(&image).unwrap();
        fs::copy(&image, folder.join("fake.jpg")).unwrap();
        fs::write(folder.join("broken.png"), "not an image").unwrap();
        fs::write(folder.join("vector.svg"), "<svg/>").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES (?1)", [root.to_str().unwrap()])
            .unwrap();
        crate::scan::tests::scan(&mut conn, 1, &root);
        let doc = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.ext == "htm")
            .unwrap();
        let db = Mutex::new(conn);
        fs::copy(&image, folder.join("unindexed.png")).unwrap();
        let get = |base: Option<&str>, refs: &[&str], small| {
            let refs = refs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
            pictures(&db, &root, &doc, base, &refs, small).map(|result| result.images)
        };
        let url = Url::from_directory_path(&folder).unwrap();
        let expected = Some(format!(
            "data:image/png;base64,{}",
            STANDARD.encode(fs::read(&image).unwrap())
        ));
        let refs = ["turn%2001.png", "unindexed.png", "fake.jpg", "broken.png", "vector.svg"];
        let small_refs = refs.map(String::from);
        let small = pictures(&db, &root, &doc, Some(url.as_str()), &small_refs, true).unwrap();
        assert_eq!(small.paths, ["review images/turn 01.png"]);
        let selected = get(Some(url.as_str()), &refs, false).unwrap();
        assert_eq!(selected[0], expected);
        assert!(selected[1..].iter().all(Option::is_none));
        let absolute = Url::from_file_path(&image).unwrap();
        for item in get(
            None,
            &["../review%20images/turn%2001.png?rev=2#here", absolute.as_str()],
            false,
        )
        .unwrap()
        {
            assert_eq!(item, expected);
        }
        let small = get(Some("../review images/"), &refs[..1], true).unwrap();
        let jpg = small[0]
            .as_ref()
            .unwrap()
            .strip_prefix("data:image/jpeg;base64,")
            .unwrap();
        let decoded = image::load_from_memory(&STANDARD.decode(jpg).unwrap()).unwrap();
        assert_eq!((decoded.width(), decoded.height()), (192, 96));
        let pic = lookup(&db, 1, "review images/turn 01.png").unwrap();
        let mut budget = Budget {
            bytes: pic.size,
            pixels: 256 * 128,
            small_bytes: 1,
        };
        assert!(budget.read(&image, &pic, false).is_some());
        assert!(budget.read(&image, &pic, false).is_none());
        budget.bytes = MAX_BYTES;
        assert!(budget.read(&image, &pic, false).is_none());
        budget.pixels = MAX_PIXELS;
        assert!(budget.read(&image, &pic, true).is_none());
        assert_eq!(
            get(Some("https://example.invalid/"), &refs[..1], false).unwrap(),
            [None]
        );
        db.lock()
            .unwrap()
            .execute("UPDATE assets SET missing_path=rel_path WHERE name='turn 01.png'", [])
            .unwrap();
        assert_eq!(get(Some(url.as_str()), &refs[..1], false).unwrap(), [None]);
        db.lock()
            .unwrap()
            .execute("UPDATE assets SET missing_path=NULL", [])
            .unwrap();
        fs::write(&image, b"changed").unwrap();
        assert_eq!(get(Some(url.as_str()), &refs[..1], false).unwrap(), [None]);
        fs::write(board, b"edited document").unwrap();
        assert!(get(None, &refs[..1], false).is_err());
    }

    #[test]
    fn invalid_or_remote_urls_do_not_resolve() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = Url::from_directory_path(tmp.path()).unwrap();
        let root = dir.to_file_path().unwrap();
        for raw in [
            "../../outside.png",
            "%2e%2e/other.png",
            "a%2fb.png",
            "a%5cb.png",
            "a%00.png",
            "a%0.png",
            "a%zz.png",
            "http://example.invalid/a.png",
            "//example.invalid/a.png",
            "file://example.invalid/a.png",
            "file://localhost/a.png",
            "file:////host/folder/a.png",
            r"\\host\pic.png",
            "asset://x",
            "data:image/png;base64,XX",
            " file:///a.png",
            "%ff.png",
            "file:picture.png",
            "C:/private.png",
        ] {
            assert!(resolve(&root, &dir, raw).is_none(), "{raw}");
        }
        for path in [
            "foo:bar.png",
            "foo./a.png",
            "foo /a.png",
            "..",
            "/image.png",
            "a//b",
            "a/../b",
        ] {
            assert!(!valid_path(path));
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_linked_files_and_directories() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let file = root.join("test.png");
        fs::write(&file, b"image").unwrap();
        symlink(file, root.join("link.png")).unwrap();
        symlink(&root, root.join("link")).unwrap();
        assert!(open(&root.join("link.png")).is_none());
        assert!(open(&root.join("link/test.png")).is_none());
    }
}
