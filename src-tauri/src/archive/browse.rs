//! One archive view. The webview supplies an asset ID, virtual
//! folder and directory ordinal. Only the catalog can supply the ZIP's OS path.
use super::{Archive, Kind, Member, index::identity};
use crate::{AppState, asset, db, err, kind, preview_cache, thumbs};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    io::Cursor,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{AppHandle, Manager, State};

pub(crate) mod documents;
pub(crate) mod extract;
pub(crate) mod imports;

const PAGE: usize = 48;
const INPUT_LIMIT: u64 = 24 * super::MIB;
const PIXELS: u64 = 16_000_000;
const CHANGED: &str = "changed";
const CANCELLED: &str = "cancelled";
const INVALID: &str = "invalid";
const LARGE: &str = "large";

struct Opened {
    id: i64,
    root: PathBuf,
    rel: String,
    identity: Option<String>,
    revision: String,
    zip: Archive,
}

impl Opened {
    fn load(id: i64, root: PathBuf, rel: String, stop: &AtomicBool) -> Result<Self, String> {
        if kind::ignored_rel(&rel, || false) {
            return Err(CHANGED.into());
        }
        let file = Archive::source(&root, &rel).map_err(|_| CHANGED)?;
        let key = identity(&file);
        let zip = Archive::list(file, stop).map_err(|_| INVALID)?;
        let revision = zip.revision(key.as_deref());
        Ok(Self {
            id,
            root,
            rel,
            identity: key,
            revision,
            zip,
        })
    }

    // Without a stable file identity, always read from a freshly opened
    // directory and bypass cached images for the previous handle.
    fn verify(&self, stop: &AtomicBool) -> Result<Option<Archive>, String> {
        if stop.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let file = Archive::source(&self.root, &self.rel).map_err(|_| CHANGED)?;
        if identity(&file) != self.identity || kind::ignored_rel(&self.rel, || false) {
            return Err(CHANGED.into());
        }
        if self.identity.is_none() {
            let latest = Archive::list(file, stop).map_err(|_| CHANGED)?;
            if latest.revision(None) != self.revision {
                return Err(CHANGED.into());
            }
            return Ok(Some(latest));
        }
        Ok(None)
    }

    fn current(&self, state: &AppState, stop: &AtomicBool) -> Result<(), String> {
        let a = asset(state, self.id).map_err(|_| CHANGED)?;
        if a.rel_path != self.rel || self.root.join(&self.rel) != Path::new(&a.path) {
            return Err(CHANGED.into());
        }
        self.verify(stop).map(|_| ())
    }
}

#[derive(Default)]
pub(crate) struct Browser {
    session: Mutex<Option<Session>>,
}

struct Session {
    plan: Option<extract::Plan>,
    token: String,
    stop: Arc<AtomicBool>,
    opened: Option<Arc<Opened>>,
    requests: HashMap<String, Arc<AtomicBool>>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        for flag in self.requests.values() {
            flag.store(true, Ordering::Relaxed)
        }
    }
}

impl Browser {
    fn with<T>(&self, token: &str, f: impl FnOnce(&mut Session) -> Result<T, String>) -> Result<T, String> {
        let mut slot = self.session.lock().unwrap();
        let session = slot.as_mut().filter(|s| s.token == token).ok_or(CANCELLED)?;
        f(session)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Location {
    asset_id: i64,
    revision: Option<String>,
    folder: String,
    offset: usize,
    focus: Option<usize>,
}

#[derive(Serialize)]
pub(crate) struct Page {
    revision: String,
    offset: usize,
    total: usize,
    skipped: usize,
    entries: Vec<Entry>,
}

#[derive(Serialize)]
pub(crate) struct Entry {
    name: String,
    // A directory (including an implicit directory) has no file ordinal.
    ordinal: Option<usize>,
    size: u64,
    preview: &'static str,
}

fn format(member: &Member) -> Option<ImageFormat> {
    let (_, ext) = member.name.rsplit_once('.')?;
    match ext.to_ascii_lowercase().as_str() {
        "png" => Some(ImageFormat::Png),
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "webp" => Some(ImageFormat::WebP),
        _ => None,
    }
}

fn page(zip: &Archive, revision: &str, loc: &Location) -> Result<Page, String> {
    if loc.revision.as_deref().is_some_and(|r| r != revision) {
        return Err(CHANGED.into());
    }
    let folder = &loc.folder;
    if !folder.is_empty() && !folder.ends_with('/') {
        return Err(INVALID.into());
    }
    let mut dirs = HashSet::new();
    let mut files = Vec::new();
    let mut skipped = 0;
    let mut found = folder.is_empty();
    for (i, m) in zip.members().iter().enumerate() {
        if !matches!(m.kind, Kind::Directory | Kind::File) {
            skipped += 1;
            continue;
        }
        // A directory marked by attributes alone may omit the final slash.
        let Some(tail) = m
            .name
            .strip_prefix(folder)
            .or_else(|| (m.kind == Kind::Directory && folder.strip_suffix('/') == Some(m.name.as_ref())).then_some(""))
        else {
            continue;
        };
        if kind::ignored_rel(m.name.trim_end_matches('/'), || m.kind == Kind::Directory) {
            continue;
        }
        found = true;
        if let Some((dir, _)) = tail.split_once('/') {
            dirs.insert(dir);
        } else if !tail.is_empty() {
            if m.kind == Kind::Directory {
                dirs.insert(tail);
            } else {
                files.push((tail, i));
            }
        }
    }
    if !found {
        return Err(CHANGED.into());
    }
    let mut dirs: Vec<_> = dirs.into_iter().collect();
    dirs.sort_unstable();
    files.sort_unstable();
    let total = dirs.len() + files.len();
    let offset = if let Some(index) = loc.focus {
        let pos = files.iter().position(|(_, i)| *i == index).ok_or(CHANGED)?;
        (dirs.len() + pos) / PAGE * PAGE
    } else {
        loc.offset.min(total.saturating_sub(1)) / PAGE * PAGE
    };
    let entries = (offset..total.min(offset + PAGE))
        .map(|pos| {
            if pos < dirs.len() {
                Entry {
                    name: dirs[pos].into(),
                    ordinal: None,
                    size: 0,
                    preview: "folder",
                }
            } else {
                let (name, ordinal) = files[pos - dirs.len()];
                let member = &zip.members()[ordinal];
                let preview = if documents::text(member) {
                    if documents::fits(member) { "document" } else { LARGE }
                } else if format(member).is_none() {
                    "unsupported"
                } else if member.size > INPUT_LIMIT {
                    LARGE
                } else {
                    "image"
                };
                Entry {
                    name: name.into(),
                    ordinal: Some(ordinal),
                    size: member.size,
                    preview,
                }
            }
        })
        .collect();
    Ok(Page {
        revision: revision.into(),
        offset,
        total,
        skipped,
        entries,
    })
}

#[tauri::command]
pub(crate) async fn archive_folder(
    app: AppHandle,
    session: String,
    first: bool,
    location: Location,
) -> Result<Page, String> {
    if first {
        *app.state::<AppState>().archive_view.session.lock().unwrap() = Some(Session {
            plan: None,
            token: session.clone(),
            stop: Arc::default(),
            opened: None,
            requests: HashMap::new(),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let view = &state.archive_view;
        let (stop, opened) = view.with(&session, |s| Ok((s.stop.clone(), s.opened.clone())))?;
        let opened = match opened {
            Some(o) if o.id == location.asset_id => o,
            None if first => {
                let a = asset(&state, location.asset_id).map_err(|_| CHANGED)?;
                let root = db::root(&state.db.lock().unwrap(), a.root_id).map_err(|_| CHANGED)?;
                Arc::new(Opened::load(a.id, root.path.into(), a.rel_path, &stop)?)
            }
            _ => return Err(CHANGED.into()),
        };
        let result = page(&opened.zip, &opened.revision, &location)?;
        opened.current(&state, &stop)?;
        view.with(&session, |s| {
            s.opened = Some(opened);
            Ok(result)
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command(async)]
pub(crate) fn archive_valid(state: State<'_, AppState>, session: String) -> bool {
    state
        .archive_view
        .with(&session, |s| Ok((s.opened.clone().ok_or(CHANGED)?, s.stop.clone())))
        .is_ok_and(|(opened, stop)| opened.current(&state, &stop).is_ok())
}

#[tauri::command]
pub(crate) fn archive_close(state: State<'_, AppState>, session: String) {
    let mut slot = state.archive_view.session.lock().unwrap();
    if slot.as_ref().is_some_and(|s| s.token == session) {
        *slot = None;
    }
}

fn decode(bytes: &[u8], expected: ImageFormat, edge: u32) -> Result<DynamicImage, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), expected);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16_384);
    limits.max_image_height = Some(16_384);
    limits.max_alloc = Some(80 * super::MIB);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(|_| INVALID)?;
    let (width, height) = decoder.dimensions();
    if u64::from(width) * u64::from(height) > PIXELS || decoder.total_bytes() > 64 * super::MIB {
        return Err(LARGE.into());
    }
    let img = DynamicImage::from_decoder(decoder).map_err(|_| INVALID)?;
    Ok(if width > edge || height > edge {
        img.thumbnail(edge, edge)
    } else {
        img
    })
}

fn output(dir: &Path, container: &str, revision: &str, ordinal: usize, edge: u32) -> PathBuf {
    let hash = blake3::hash(format!("zip-v1|{revision}|{ordinal}|{edge}").as_bytes());
    dir.join(format!("{}.zip.{}.png", &container[..32], &hash.to_hex()[..32]))
}

fn render(
    opened: &Opened,
    ordinal: usize,
    edge: u32,
    out: &Path,
    stop: &AtomicBool,
) -> Result<Option<DynamicImage>, String> {
    let fresh = opened.verify(stop)?;
    let zip = fresh.as_ref().unwrap_or(&opened.zip);
    let member = zip
        .members()
        .get(ordinal)
        .filter(|m| m.kind == Kind::File && !kind::ignored_rel(&m.name, || false))
        .ok_or(INVALID)?;
    let expected = format(member).ok_or("unsupported")?;
    if member.size > INPUT_LIMIT {
        return Err(LARGE.into());
    }
    if opened.identity.is_some() && thumbs::valid_png(out) {
        return Ok(None);
    }
    let mut bytes = Vec::with_capacity(member.size as usize);
    zip.read_members(&[ordinal], stop, |_, chunk| {
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .map_err(|_| INVALID)?;
    if stop.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    let img = decode(&bytes, expected, edge)?;
    Ok(Some(img))
}

// Archive decoding has its own single permit. A burst of 16 MP entries must
// leave memory and the regular thumbnail queue available for the library.
static DECODER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

#[tauri::command]
pub(crate) async fn archive_preview(
    app: AppHandle,
    session: String,
    request: String,
    ordinal: usize,
    large: bool,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    let generation = *state.preview_generation.read().unwrap();
    let stop = Arc::<AtomicBool>::default();
    state.archive_view.with(&session, |s| {
        if s.requests.len() >= 64 || s.requests.contains_key(&request) {
            return Err(CANCELLED.into());
        }
        s.requests.insert(request.clone(), stop.clone());
        Ok(())
    })?;
    let handle = app.clone();
    let permit = DECODER.acquire().await.map_err(err)?;
    // Queued work must not keep a closed archive (up to 100k names) alive.
    let opened = state.archive_view.with(&session, |s| {
        if stop.load(Ordering::Relaxed) || s.opened.is_none() {
            s.requests.remove(&request);
            return Err(CANCELLED.into());
        }
        Ok(s.opened.clone().unwrap())
    })?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let state = handle.state::<AppState>();
        if stop.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        if *state.preview_generation.read().unwrap() != generation {
            return Err(CANCELLED.into());
        }
        let a = asset(&state, opened.id).map_err(|_| CHANGED)?;
        let container = thumbs::cache_name(&a.path, a.size, a.cache_stamp);
        let edge = if large { 960 } else { 192 };
        let out = output(
            if large { &state.previews_dir } else { &state.thumbs_dir },
            &container,
            &opened.revision,
            ordinal,
            edge,
        );
        let img = render(&opened, ordinal, edge, &out, &stop)?;
        opened.current(&state, &stop)?;
        let _guard = preview_cache::check_generation(&state, generation).map_err(|_| CANCELLED)?;
        if let Some(img) = img {
            thumbs::save(&img, &out).map_err(|_| INVALID)?;
        }
        state.storage.protect(&out);
        Ok(out.display().to_string())
    })
    .await
    .map_err(err);
    drop(permit);
    state.archive_view.with(&session, |s| {
        s.requests.remove(&request);
        Ok(())
    })?;
    result?
}

#[tauri::command]
pub(crate) fn archive_cancel_preview(state: State<'_, AppState>, session: String, request: String) {
    let _ = state.archive_view.with(&session, |s| {
        if let Some(stop) = s.requests.remove(&request) {
            stop.store(true, Ordering::Relaxed);
        }
        Ok(())
    });
}

#[cfg(test)]
mod tests;
