mod ai;
mod analysis;
pub mod archive;
mod aseprite;
mod audio;
mod background;
mod backup;
mod blend;
mod bridge;
mod copy;
mod db;
mod document;
mod dupes;
mod folder_state;
mod inspection;
mod kind;
mod mcp;
mod meaning;
mod packs;
#[cfg(test)]
mod performance;
mod preview_app;
mod preview_cache;
mod projects;
mod receipts;
mod refresh;
mod rights;
mod scan;
mod startup;
mod storage;
mod tagging;
mod thumbs;
mod timings;
#[cfg(windows)]
mod tray;
mod watch;

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_opener::OpenerExt;

use background::Availability;
use db::{Asset, Collection, Root};
use scan::recovery::maintenance;

pub struct AppState {
    pub db: Mutex<Connection>,
    duplicates: dupes::Cache,
    copies: receipts::Jobs,
    pub(crate) thumbs_dir: PathBuf,
    storage: storage::Storage,
    previews_dir: PathBuf,
    drag_icon: PathBuf,
    thumb_permits: tokio::sync::Semaphore,
    preview_generation: std::sync::RwLock<u64>,
    watchers: Mutex<HashMap<i64, watch::Watcher>>,
    scanning: Mutex<HashSet<i64>>,
    background: Mutex<background::Queue>,
    archives: archive::jobs::Jobs,
    archive_view: archive::browse::Browser,
    maintenance: maintenance::Maintenance,
    /// Number of the last `assets-delta` sent. Only changed with the db lock held, so it matches what's committed.
    seq: AtomicU64,
    data_dir: PathBuf,
    /// How restoring a backup at launch went, until the frontend asks.
    restored: Mutex<Option<Result<(), String>>>,
}

impl AppState {
    fn db_path(&self) -> PathBuf {
        self.data_dir.join("asset-den.db")
    }
    fn backups_dir(&self) -> PathBuf {
        self.data_dir.join("backups")
    }
    fn pending_restore(&self) -> PathBuf {
        self.data_dir.join("restore.db")
    }
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn with_db<T>(state: &AppState, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, String> {
    f(&state.db.lock().unwrap()).map_err(err)
}

fn asset(state: &AppState, id: i64) -> Result<Asset, String> {
    db::asset(&state.db.lock().unwrap(), id)
}

/// Puts the calling thread at low OS priority, so background work yields the CPU to the UI and on-screen thumbnails.
/// Only for threads that end with their work (Linux can't raise it back, so a reused pool thread would stay slow), and
/// that don't hold the db lock (a waiting UI command would wait on a thread that rarely gets the CPU).
pub(crate) fn low_priority() {
    if let Err(e) = thread_priority::set_current_thread_priority(thread_priority::ThreadPriority::Min) {
        eprintln!("thread priority: {e:?}");
    }
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ScanPhase {
    Queued,
    Preparing,
    Indexing,
    Checking,
    Metadata,
    Stopped,
    Complete,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ScanProgress {
    root_id: i64,
    count: usize,
    phase: ScanPhase,
    done: bool,
    status: Availability,
    /// The root folder couldn't be read (an unplugged drive, a renamed folder), so its assets were kept as they were.
    missing: bool,
}

fn scan_progress(app: &AppHandle, id: i64, count: usize, phase: ScanPhase, status: Availability) {
    let _ = app.emit(
        "scan-progress",
        ScanProgress {
            root_id: id,
            count,
            phase,
            done: matches!(phase, ScanPhase::Complete | ScanPhase::Stopped),
            status,
            missing: status == Availability::Offline,
        },
    );
}

/// Changed or added rows and removed ids, numbered so the UI can tell when it missed one and must reload.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AssetsDelta {
    seq: u64,
    upserted: Vec<Asset>,
    removed: Vec<i64>,
}

/// Sends the UI the current state of the rows in `touched`. Call with the db lock held (`conn`), so deltas are numbered
/// and sent in commit order. Emitting only queues the event, so it doesn't hold the lock for long.
pub(crate) fn emit_delta(app: &AppHandle, conn: &Connection, touched: &[i64]) {
    if touched.is_empty() {
        return;
    }
    // On error the number is still used up: the UI sees the gap and reloads everything.
    let seq = app.state::<AppState>().seq.fetch_add(1, Ordering::SeqCst) + 1;
    match db::delta(conn, touched) {
        Ok((upserted, removed)) => {
            let _ = app.emit("assets-delta", AssetsDelta { seq, upserted, removed });
        }
        Err(e) => eprintln!("delta: {e}"),
    }
}

fn run_scan(
    app: &AppHandle,
    root: &Root,
    identity: Option<notify_debouncer_full::file_id::FileId>,
    stop: &std::sync::atomic::AtomicBool,
    changed: &mut Vec<i64>,
) {
    let timer = timings::start();
    let state = app.state::<AppState>();
    let phase = std::cell::Cell::new(ScanPhase::Preparing);
    let index = watch::index(&state, root.id);
    let monitor = scan::Monitor {
        index: index.as_ref(),
        phase: &mut |next, n| {
            phase.set(next);
            scan_progress(app, root.id, n, next, Availability::Pending);
        },
    };
    // Commits in batches and sends each batch's changes, so the UI shows (and thumbnails) assets while it runs.
    let path = Path::new(&root.path);
    let mut last = None::<std::time::Instant>;
    let result = scan::reconcile_live(&state.db, root.id, path, path, stop, monitor, |conn, n, touched| {
        emit_delta(app, conn, touched);
        changed.extend_from_slice(touched);
        // Show the first nonempty commit immediately. Metadata updates don't
        // increase the file count, and should not rerender the whole library.
        if n > 0 && phase.get() == ScanPhase::Indexing && last.is_none_or(|t| t.elapsed().as_millis() >= 200) {
            scan_progress(app, root.id, n, phase.get(), Availability::Pending);
            last = Some(std::time::Instant::now());
        }
    });
    let verified = !stop.load(Ordering::Acquire)
        && matches!(result, Ok((Some(_), true)))
        && identity == maintenance::identity(path);
    let scanned = result.map(|(count, _)| count).unwrap_or_else(|e| {
        eprintln!("scan {}: {e}", root.path);
        Some(0)
    });
    timer.finish("scan", scanned.unwrap_or(0));
    let mut queue = state.background.lock().unwrap();
    if !queue.availability.contains_key(&root.id) {
        return; // The root was removed while the worker was winding down.
    }
    let stopped = stop.load(Ordering::Acquire);
    // Commit completion and eligibility for missing-file review together.
    // A concurrent Stop or removal must never authorize cleanup on a partial walk.
    {
        let mut complete = state.maintenance.complete.lock().unwrap();
        complete.remove(&root.id);
        if verified
            && !stopped
            && let Some(identity) = identity
        {
            complete.insert(root.id, identity);
        }
    }
    let status = queue.record(root.id, Availability::completed(scanned, verified, stopped));
    let phase = if status == Availability::Pending {
        ScanPhase::Queued
    } else if stopped {
        ScanPhase::Stopped
    } else {
        ScanPhase::Complete
    };
    let count = if phase == ScanPhase::Queued {
        0
    } else {
        scanned.unwrap_or(0)
    };
    scan_progress(app, root.id, count, phase, status);
}

// Register before walking so a change during the scan is queued for replay.
fn activate_root(app: &AppHandle, root: &Root) {
    match watch::start(app.clone(), root.id, PathBuf::from(&root.path)) {
        Ok(w) => {
            let state = app.state::<AppState>();
            let conn = state.db.lock().unwrap();
            if db::root(&conn, root.id).is_ok_and(|r| r.path == root.path)
                && state.background.lock().unwrap().mode != refresh::Mode::Manual
            {
                state.watchers.lock().unwrap().insert(root.id, w);
            }
        }
        Err(e) => eprintln!("watch {}: {e}", root.path),
    }
}

/// Lowercased on Windows and macOS, where paths are usually case-insensitive.
fn path_key(p: &str) -> PathBuf {
    let p = p.trim_end_matches(['/', '\\']);
    if cfg!(any(windows, target_os = "macos")) {
        PathBuf::from(p.to_lowercase())
    } else {
        PathBuf::from(p)
    }
}

/// Whether one folder is the other or inside it.
fn overlaps(a: &str, b: &str) -> bool {
    let (a, b) = (path_key(a), path_key(b));
    a.starts_with(&b) || b.starts_with(&a)
}

/// Refuses `path` when it holds, or is inside, one of the app's `own` folders (data, cache): indexing its database and
/// caches would never settle, as each commit changes a file it watches.
fn not_own_folder(path: &str, own: [&Path; 2]) -> Result<(), String> {
    for own in own {
        if overlaps(path, &own.to_string_lossy()) {
            return Err(format!(
                "{path} overlaps the folder where Mimikit keeps its own data ({}). Choose the folder your assets are in instead.",
                own.display()
            ));
        }
    }
    Ok(())
}

/// The user's ignored folder names, plus the app's data and cache folders (both named after its identifier), so a
/// library folder added before root_path refused ones holding them doesn't index them.
fn ignore_folders(names: &[String], data_dir: &Path) {
    let own = data_dir.file_name().map(|n| n.to_string_lossy().into_owned());
    kind::set_extra_ignored(&[names, own.as_slice()].concat());
}

#[derive(Serialize)]
struct ListedRoot {
    #[serde(flatten)]
    root: Root,
    status: Availability,
}

#[tauri::command(async)]
fn list_roots(state: State<'_, AppState>) -> Result<Vec<ListedRoot>, String> {
    let roots = timings::query(&state.db, "roots.read", db::roots).map_err(err)?;
    // Don't probe every mount before returning the saved library. Workers
    // remember completions that arrived before the WebView began listening.
    let queue = state.background.lock().unwrap();
    Ok(roots
        .into_iter()
        .map(|mut root| {
            let status = queue.status(root.id);
            root.missing = status == Availability::Offline;
            ListedRoot { root, status }
        })
        .collect())
}

/// Checks `path` can be a library folder and returns it tidied. `except` is the root being relinked, which may overlap
/// its own old path.
fn root_path(state: &AppState, path: &str, except: Option<i64>) -> Result<String, String> {
    let dir = Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(format!("{path} is not a folder."));
    }
    not_own_folder(
        path,
        [&state.data_dir, state.thumbs_dir.parent().unwrap_or(&state.thumbs_dir)],
    )?;
    distinct_root(&state.db.lock().unwrap(), path, except)?;
    if state.storage.excludes(dir) {
        return Err("Choose a folder outside Mimikit's cache.".into());
    }
    let path = path.trim_end_matches(['/', '\\']).to_string();
    Ok(if path.ends_with(':') { format!("{path}\\") } else { path })
}

fn distinct_root(conn: &Connection, path: &str, except: Option<i64>) -> Result<(), String> {
    for r in db::roots(conn).map_err(err)? {
        if Some(r.id) != except && overlaps(path, &r.path) {
            return Err(format!(
                "{path} overlaps a folder that's already in the library ({}).",
                r.path
            ));
        }
    }
    Ok(())
}

#[tauri::command(async)]
fn add_root(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<Root, String> {
    let path = root_path(&state, &path, None)?;
    let conn = state.db.lock().unwrap();
    distinct_root(&conn, &path, None)?;
    conn.execute(
        "INSERT INTO roots (id,path) SELECT max(root,coalesce((SELECT max(id) FROM roots),0))+1,?1 FROM deleted_ids",
        [&path],
    )
    .map_err(err)?;
    let root = Root {
        id: conn.last_insert_rowid(),
        path,
        missing: false,
    };
    background::enqueue(&app, root.clone(), true, true, vec![]);
    Ok(root)
}

/// Forgets a folder. Only the library entry goes; the files are never touched.
#[tauri::command(async)]
fn remove_root(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let watcher = with_db(&state, |c| {
        c.execute("DELETE FROM roots WHERE id = ?1", [id])?;
        state.background.lock().unwrap().remove(id);
        state.scanning.lock().unwrap().remove(&id);
        state.maintenance.complete.lock().unwrap().remove(&id);
        // Its assets leave the counts Settings shows, as a scan's would.
        analysis::emit_status(&app, c);
        meaning::emit_status(&app, c);
        Ok(state.watchers.lock().unwrap().remove(&id))
    })?;
    drop(watcher);
    archive::jobs::changed(&app, id, None, true);
    Ok(())
}

#[tauri::command(async)]
fn rescan(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let conn = state.db.lock().unwrap();
    let root = db::root(&conn, id).map_err(err)?;
    background::enqueue(&app, root, true, true, vec![]);
    Ok(())
}

#[tauri::command]
fn prioritize_root(state: State<'_, AppState>, id: Option<i64>) {
    state.background.lock().unwrap().visible = id;
}

#[tauri::command]
fn cancel_scan(app: AppHandle, state: State<'_, AppState>, id: i64) {
    let mut queue = state.background.lock().unwrap();
    if queue.cancel(id) {
        state.maintenance.complete.lock().unwrap().remove(&id);
        if !queue.has_work(id) {
            state.scanning.lock().unwrap().remove(&id);
        }
        scan_progress(&app, id, 0, ScanPhase::Stopped, Availability::Incomplete);
    }
}

#[derive(Serialize)]
struct RelinkCheck {
    found: usize,
    checked: usize,
}

/// How many of a root's files (a random sample) are at `path`, so the UI can warn before a relink whose rescan would
/// drop the rest along with their tags.
#[tauri::command(async)]
fn check_relink(state: State<'_, AppState>, id: i64, path: String) -> Result<RelinkCheck, String> {
    let dir = PathBuf::from(root_path(&state, &path, Some(id))?);
    let rels: Vec<String> = with_db(&state, |c| {
        c.prepare("SELECT rel_path FROM available_assets WHERE root_id = ?1 ORDER BY random() LIMIT 200")?
            .query_map([id], |r| r.get(0))?
            .collect()
    })?;
    let found = rels.iter().filter(|r| dir.join(r.as_str()).is_file()).count();
    Ok(RelinkCheck {
        found,
        checked: rels.len(),
    })
}

/// Points a root at the folder it moved to. Assets keep their ids, so tags, ratings, notes and collections stay; the
/// rescan then sweeps the files that aren't there.
#[tauri::command(async)]
fn relink_root(app: AppHandle, state: State<'_, AppState>, id: i64, path: String) -> Result<Root, String> {
    let path = root_path(&state, &path, Some(id))?;
    // Recheck after the potentially slow probe. No old watcher callback can
    // enter between the path change and reserving the new scan.
    let conn = state.db.lock().unwrap();
    distinct_root(&conn, &path, Some(id))?;
    if state.scanning.lock().unwrap().contains(&id) {
        return Err("This folder is being scanned. Try again when it's done.".into());
    }
    folder_state::relink(&conn, id, &path).map_err(err)?;
    let root = db::root(&conn, id).map_err(err)?;
    let watcher = state.watchers.lock().unwrap().remove(&id);
    state.maintenance.complete.lock().unwrap().remove(&id);
    background::enqueue(&app, root.clone(), true, true, vec![]);
    drop(conn);
    drop(watcher);
    Ok(root)
}

#[derive(Serialize)]
struct AssetList {
    /// The last delta these rows include; the UI applies only later ones.
    seq: u64,
    #[serde(serialize_with = "serialize_rows")]
    rows: Vec<Asset>,
}

// Only the full load uses positional rows (see AssetRow in src/lib/delta.ts).
// Stream the fields into the response without building a second copy of the
// library. Deltas and individual assets keep their named fields.
fn serialize_rows<S: serde::Serializer>(rows: &[Asset], serializer: S) -> Result<S::Ok, S::Error> {
    // Existing rows retain the compact scalar stamp. Never invent an import
    // date for an asset observed before this information was recorded.
    #[derive(Serialize)]
    #[serde(untagged)]
    enum Stamp {
        Legacy(i64),
        Observed(i64, i64),
    }
    let encode = timings::start();
    let result = serializer.collect_seq(rows.iter().map(|a| {
        let audio = [a.duration_ms, a.sample_rate, a.channels, a.bits];
        let tags = (!a.tags.is_empty() || !a.suggested.is_empty()).then_some((&a.tags, &a.suggested));
        (
            a.id,
            a.root_id,
            &a.rel_path,
            &a.path,
            &a.name,
            &a.ext,
            &a.kind,
            a.size,
            a.mtime,
            a.first_indexed
                .map_or(Stamp::Legacy(a.cache_stamp), |ms| Stamp::Observed(a.cache_stamp, ms)),
            a.width,
            a.height,
            a.favorite,
            a.rating,
            tags,
            audio.iter().any(Option::is_some).then_some(audio),
        )
    }));
    encode.finish("snapshot.encode", rows.len());
    result
}

// Read the sequence and rows under the same lock, then serialize off the UI thread.
#[tauri::command(async)]
fn list_assets(state: State<'_, AppState>) -> Result<AssetList, String> {
    timings::query(&state.db, "snapshot.read", |c| {
        Ok(AssetList {
            seq: state.seq.load(Ordering::SeqCst),
            rows: db::assets(c, None)?,
        })
    })
    .map_err(err)
}

/// Full-size PNG for image formats the webview can't display (TGA, PSD, TIFF, Aseprite), and of a .blend's preview.
#[tauri::command]
async fn preview(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<String, String> {
    let a = asset(&state, id)?;
    if !kind::drawable(&a.ext) {
        return Err("No preview for this file type".into());
    }
    let out = state
        .previews_dir
        .join(thumbs::cache_name(&a.path, a.size, a.cache_stamp));
    let generation = *state.preview_generation.read().unwrap();
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    let made = tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _guard = preview_cache::check_generation(&state, generation)?;
        let made = thumbs::preview(Path::new(&a.path), &a.ext, &out)?;
        state.storage.protect(&made);
        Ok::<_, String>(made)
    })
    .await
    .map_err(err)??;
    Ok(made.display().to_string())
}

#[derive(Serialize)]
struct AsepriteFrames {
    /// How long each frame shows, in ms.
    durations: Vec<u16>,
    /// A PNG of every frame side by side, cached with the previews; None for a single frame.
    strip: Option<String>,
}

/// The frames of an Aseprite file, for Animate.
#[tauri::command]
async fn aseprite_frames(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<AsepriteFrames, String> {
    let a = asset(&state, id)?;
    if !matches!(a.ext.as_str(), "ase" | "aseprite") {
        return Err("Not an Aseprite file".into());
    }
    let out = state
        .previews_dir
        .join(thumbs::cache_name(&a.path, a.size, a.cache_stamp))
        .with_extension("strip.png");
    let generation = *state.preview_generation.read().unwrap();
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _guard = preview_cache::check_generation(&state, generation)?;
        let bytes = std::fs::read(&a.path).map_err(err)?;
        let durations = aseprite::durations(&bytes);
        let strip = match durations.len() {
            0 => return Err("Not an Aseprite file".into()),
            1 => None,
            _ => {
                let strip = thumbs::aseprite_strip(&bytes, &out)?;
                state.storage.protect(&strip);
                Some(strip.display().to_string())
            }
        };
        Ok(AsepriteFrames { durations, strip })
    })
    .await
    .map_err(err)?
}

/// A WAV copy of a sound the webview can't play (AIFF), converted on first request and cached with the previews.
#[tauri::command]
async fn playable_audio(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<String, String> {
    let a = asset(&state, id)?;
    if !kind::needs_wav(&a.ext) {
        return Err("No preview for this file type".into());
    }
    let out = state
        .previews_dir
        .join(thumbs::cache_name(&a.path, a.size, a.cache_stamp))
        .with_extension("wav");
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _guard = state.preview_generation.read().unwrap();
        if !out.exists() {
            audio::to_wav(Path::new(&a.path), &a.ext, &out)?;
        }
        state.storage.protect(&out);
        Ok(out.display().to_string())
    })
    .await
    .map_err(err)?
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TextPreview {
    pub(crate) text: String,
    truncated: bool,
}

const TEXT_LIMIT: u64 = 1024 * 1024;

pub(crate) fn read_capped(path: &Path, limit: u64) -> Result<TextPreview, String> {
    let file = std::fs::File::open(path).map_err(err)?;
    let mut buf = Vec::new();
    file.take(limit + 1).read_to_end(&mut buf).map_err(err)?;
    let truncated = buf.len() as u64 > limit;
    buf.truncate(limit as usize);
    Ok(TextPreview {
        text: String::from_utf8_lossy(&buf).into_owned(),
        truncated,
    })
}

#[tauri::command]
fn set_favorite(state: State<'_, AppState>, ids: Vec<i64>, favorite: bool) -> Result<(), String> {
    with_db(&state, |c| db::set_favorite(c, &ids, favorite))
}

#[tauri::command]
fn set_rating(state: State<'_, AppState>, ids: Vec<i64>, rating: u8) -> Result<(), String> {
    db::set_rating(&state.db.lock().unwrap(), &ids, rating)
}

#[tauri::command]
fn list_licenses(state: State<'_, AppState>) -> Result<Vec<rights::Record>, String> {
    with_db(&state, rights::list)
}

#[tauri::command]
fn save_license(state: State<'_, AppState>, record: rights::Record, clear: bool) -> Result<(), String> {
    rights::save(&mut state.db.lock().unwrap(), &record, clear)
}

#[tauri::command]
fn write_credits(dir: String, markdown: bool, contents: String) -> Result<String, String> {
    rights::write(Path::new(&dir), markdown, &contents)
}

#[tauri::command]
fn list_projects(state: State<'_, AppState>) -> Result<Vec<projects::Project>, String> {
    with_db(&state, projects::list)
}

#[tauri::command]
async fn register_project(app: AppHandle, path: String) -> Result<i64, String> {
    tauri::async_runtime::spawn_blocking(move || projects::register(&app.state::<AppState>().db.lock().unwrap(), &path))
        .await
        .map_err(err)?
}

#[tauri::command]
async fn relink_project(app: AppHandle, project: i64, path: String, combine: Option<bool>) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        projects::workspace::relink(
            &app.state::<AppState>().db.lock().unwrap(),
            project,
            &path,
            combine.unwrap_or(false),
        )
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn project_items(
    state: State<'_, AppState>,
    project: i64,
    exports: bool,
) -> Result<Vec<projects::workspace::Item>, String> {
    with_db(&state, |c| projects::workspace::items(c, project, exports))
}

#[tauri::command]
fn set_shortlist(state: State<'_, AppState>, project: i64, ids: Vec<i64>, add: bool) -> Result<(), String> {
    projects::workspace::shortlist(&state.db.lock().unwrap(), project, &ids, add)
}

#[tauri::command]
fn forget_project(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    with_db(&state, |c| projects::forget(c, id))
}

#[tauri::command]
async fn check_godot(app: AppHandle, project: i64) -> Result<projects::godot::Evidence, String> {
    tauri::async_runtime::spawn_blocking(move || projects::godot::check(&app.state::<AppState>().db, project))
        .await
        .map_err(err)?
}

#[tauri::command]
async fn compare_export(app: AppHandle, project: i64, receipt: i64) -> Result<projects::Comparison, String> {
    tauri::async_runtime::spawn_blocking(move || {
        projects::compare(&app.state::<AppState>().db, project, receipt).map_err(err)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn project_history(state: State<'_, AppState>, id: i64, before: Option<i64>) -> Result<Vec<projects::Receipt>, String> {
    with_db(&state, |c| projects::history(c, id, before))
}

#[tauri::command]
fn list_packs(state: State<'_, AppState>) -> Result<Vec<packs::Pack>, String> {
    with_db(&state, packs::list)
}

#[tauri::command]
fn create_pack(
    state: State<'_, AppState>,
    root_id: i64,
    folder: String,
    details: packs::Details,
) -> Result<i64, String> {
    packs::create(&mut state.db.lock().unwrap(), root_id, &folder, &details)
}

#[tauri::command]
fn update_pack(
    state: State<'_, AppState>,
    id: i64,
    details: packs::Details,
    purchase: Option<String>,
) -> Result<(), String> {
    let mut conn = state.db.lock().unwrap();
    let tx = conn.transaction().map_err(err)?;
    packs::update(&tx, id, &details)?;
    if let Some(note) = purchase {
        tx.execute(
            "UPDATE archive_imports SET purchase=?1 WHERE pack_id=?2",
            rusqlite::params![note.trim(), id],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)
}

#[tauri::command]
fn delete_pack(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    with_db(&state, |conn| packs::remove(conn, id))
}

#[tauri::command(async)]
fn missing_count(state: State<'_, AppState>) -> Result<usize, String> {
    timings::query(&state.db, "missing.count", |c| state.maintenance.count(c)).map_err(err)
}

#[tauri::command(async)]
fn missing_page(
    state: State<'_, AppState>,
    filter: maintenance::Filter,
    after: Option<(i64, i64)>,
) -> Result<maintenance::Page, String> {
    timings::query(&state.db, "missing.page", |c| maintenance::page(c, filter, after)).map_err(err)
}

#[tauri::command]
async fn preview_missing(app: AppHandle, selection: maintenance::Selection) -> Result<maintenance::Preview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.maintenance.preview(&state.db, &state.scanning, selection)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn cancel_missing(state: State<'_, AppState>, token: String) {
    state.maintenance.cancel(&token);
}

#[tauri::command]
async fn forget_missing(app: AppHandle, token: String) -> Result<maintenance::Outcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state
            .maintenance
            .apply(&state.db, &state.scanning, &token, &state.data_dir)
    })
    .await
    .map_err(err)?
}

#[tauri::command(async)]
fn relink_asset(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    target: i64,
    path: String,
    stamp: i64,
) -> Result<(), String> {
    let ids = [id, target];
    {
        let mut conn = state.db.lock().unwrap();
        scan::recovery::relink(&mut conn, id, target, &path, stamp)?;
        emit_delta(&app, &conn, &ids);
    }
    let _ = app.emit("assets-changed", true);
    analysis::changed(&app, &ids);
    meaning::changed(&app, &ids);
    if let Ok(source) = asset(&state, id)
        && source.ext == "zip"
    {
        archive::jobs::changed(&app, source.root_id, None, true);
    }
    Ok(())
}

#[tauri::command(async)]
fn list_notes(state: State<'_, AppState>) -> Result<HashMap<i64, String>, String> {
    with_db(&state, db::notes)
}

/// Returns the note as stored (trimmed; null when cleared).
#[tauri::command]
fn set_note(state: State<'_, AppState>, id: i64, note: String) -> Result<Option<String>, String> {
    db::set_note(&state.db.lock().unwrap(), id, &note)
}

#[tauri::command]
fn add_tag(state: State<'_, AppState>, ids: Vec<i64>, tag: String) -> Result<String, String> {
    let tag = db::clean_tag(&tag)?;
    with_db(&state, |c| db::add_tag(c, &ids, &tag))?;
    Ok(tag)
}

#[tauri::command]
fn remove_tag(state: State<'_, AppState>, ids: Vec<i64>, tag: String) -> Result<(), String> {
    with_db(&state, |c| db::remove_tag(c, &ids, &tag))
}

#[tauri::command(async)]
fn tag_groups(state: State<'_, AppState>) -> Result<Vec<db::TagGroup>, String> {
    with_db(&state, db::tag_groups)
}

#[tauri::command]
fn create_tag_group(state: State<'_, AppState>, name: String) -> Result<i64, String> {
    db::create_tag_group(&state.db.lock().unwrap(), &name)
}

#[tauri::command]
fn rename_tag_group(state: State<'_, AppState>, id: i64, name: String) -> Result<String, String> {
    db::rename_tag_group(&state.db.lock().unwrap(), id, &name)
}

/// Its tags become ungrouped. Returns the snapshot for Undo (restore_tags).
#[tauri::command]
fn delete_tag_group(state: State<'_, AppState>, id: i64) -> Result<db::TagSnapshot, String> {
    with_db(&state, |c| db::delete_tag_group(c, id))
}

#[tauri::command]
fn move_tag_group(state: State<'_, AppState>, id: i64, position: usize) -> Result<(), String> {
    with_db(&state, |c| db::move_tag_group(c, id, position))
}

/// Puts tags in a group (null: ungrouped). Returns the snapshot for Undo.
#[tauri::command]
fn set_tag_group(state: State<'_, AppState>, tags: Vec<String>, group: Option<i64>) -> Result<db::TagSnapshot, String> {
    db::set_tag_group(&state.db.lock().unwrap(), &tags, group)
}

/// Renames tags across the library, or merges them into `to` when it exists. Returns the snapshot for Undo.
#[tauri::command]
fn rename_tags(
    app: AppHandle,
    state: State<'_, AppState>,
    from: Vec<String>,
    to: String,
) -> Result<db::TagSnapshot, String> {
    let conn = state.db.lock().unwrap();
    let (snap, touched) = db::rename_tags(&conn, &from, &to)?;
    emit_delta(&app, &conn, &touched);
    Ok(snap)
}

/// Deletes tags from every asset. Returns the snapshot for Undo and how many smart collections still name them.
#[tauri::command]
fn delete_tags(
    app: AppHandle,
    state: State<'_, AppState>,
    tags: Vec<String>,
) -> Result<(db::TagSnapshot, usize), String> {
    let conn = state.db.lock().unwrap();
    let (snap, rules, touched) = db::delete_tags(&conn, &tags)?;
    emit_delta(&app, &conn, &touched);
    Ok((snap, rules))
}

#[tauri::command]
fn restore_tags(app: AppHandle, state: State<'_, AppState>, snapshot: db::TagSnapshot) -> Result<(), String> {
    let conn = state.db.lock().unwrap();
    let touched = db::restore_tags(&conn, &snapshot).map_err(err)?;
    emit_delta(&app, &conn, &touched);
    Ok(())
}

#[tauri::command]
fn get_sprite_sheet(state: State<'_, AppState>, id: i64) -> Result<Option<db::SpriteSheet>, String> {
    with_db(&state, |c| db::sprite_sheet(c, id))
}

#[tauri::command]
fn set_sprite_sheet(state: State<'_, AppState>, id: i64, sheet: db::SpriteSheet) -> Result<(), String> {
    db::set_sprite_sheet(&state.db.lock().unwrap(), id, sheet)
}

#[tauri::command(async)]
fn list_collections(state: State<'_, AppState>) -> Result<Vec<Collection>, String> {
    with_db(&state, db::collections)
}

/// A plain collection, or a smart one when `rule` is given.
#[tauri::command]
fn create_collection(state: State<'_, AppState>, name: String, rule: Option<db::Rule>) -> Result<i64, String> {
    db::create_collection(&state.db.lock().unwrap(), &name, rule.as_ref())
}

#[tauri::command]
fn set_collection_rule(state: State<'_, AppState>, id: i64, rule: db::Rule) -> Result<(), String> {
    db::set_rule(&state.db.lock().unwrap(), id, &rule)
}

#[tauri::command]
fn delete_collection(state: State<'_, AppState>, id: i64) -> Result<(), String> {
    with_db(&state, |c| {
        c.execute("DELETE FROM collections WHERE id = ?1", [id]).map(|_| ())
    })
}

#[tauri::command]
fn set_in_collection(state: State<'_, AppState>, collection: i64, ids: Vec<i64>, member: bool) -> Result<(), String> {
    with_db(&state, |c| db::set_in_collection(c, collection, &ids, member))
}

#[tauri::command]
async fn find_duplicates(app: AppHandle, background: Option<bool>) -> Result<Option<Vec<dupes::DupGroup>>, String> {
    if background == Some(true) && app.state::<AppState>().background.lock().unwrap().defer_duplicates() {
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        state.duplicates.find(&state.db).map(Some)
    })
    .await
    .map_err(err)?
    .map_err(err)
}

/// Dominant colours of every analysed image, for search by colour. Later ones arrive with `image-features` events.
#[tauri::command(async)]
fn image_colors(state: State<'_, AppState>) -> Result<Vec<(i64, Vec<analysis::Swatch>)>, String> {
    with_db(&state, analysis::colors)
}

/// Images that look like `id`, closest first: their difference hashes differ in at most `max_distance` of 64 bits.
/// Only analysed images can match; `id` itself is analysed first if it isn't yet.
#[tauri::command]
async fn find_similar(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    max_distance: u32,
) -> Result<Vec<i64>, String> {
    let hash = match with_db(&state, |c| analysis::dhash_of(c, id))? {
        Some(h) => h,
        None => {
            let a = asset(&state, id)?;
            if a.kind != "image" || !kind::decodable(&a.ext) {
                return Err("Find similar works on PNG, JPEG, GIF, WebP, BMP, TGA, PSD, TIFF, ICO, DDS, EXR, HDR, QOI and Aseprite images.".into());
            }
            let thumb = state
                .thumbs_dir
                .join(thumbs::cache_name(&a.path, a.size, a.cache_stamp));
            let _permit = state.thumb_permits.acquire().await.map_err(err)?;
            let (path, ext) = (a.path.clone(), a.ext.clone());
            let f = tauri::async_runtime::spawn_blocking(move || analysis::features(Path::new(&path), &ext, &thumb))
                .await
                .map_err(err)?
                .map_err(|e| format!("Couldn't read {}: {e}", a.name))?;
            let hash = f.dhash;
            with_db(&state, |c| {
                analysis::store(c, &[(a.id, a.size, a.cache_stamp, Some(f))])?;
                analysis::emit_status(&app, c);
                Ok(())
            })?;
            hash
        }
    };
    with_db(&state, |c| analysis::similar(c, id, hash, max_distance))
}

/// How many images are analysed, and the pass's state. Changes come as `analysis-status` events.
#[tauri::command(async)]
fn analysis_status(state: State<'_, AppState>) -> Result<analysis::Status, String> {
    with_db(&state, analysis::status)
}

/// "Analyse images": analyses every image that isn't yet on low-priority threads, or resumes a paused pass.
#[tauri::command]
fn analyse_images(app: AppHandle) {
    analysis::start(&app);
}

#[tauri::command]
fn pause_analysis(app: AppHandle, paused: bool) {
    analysis::pause(&app, paused);
}

/// Stops the pass. What it analysed so far is kept.
#[tauri::command]
fn cancel_analysis(app: AppHandle) {
    analysis::cancel(&app);
}

#[tauri::command]
fn set_keep_analysed(app: AppHandle, state: State<'_, AppState>, on: bool) -> Result<(), String> {
    with_db(&state, |c| {
        analysis::set_keep(c, on)?;
        analysis::emit_status(&app, c);
        Ok(())
    })
}

/// "Not duplicates" / "Keep both": hides a group until it's un-ignored.
#[tauri::command]
fn set_duplicate_ignored(state: State<'_, AppState>, hash: String, ignored: bool) -> Result<(), String> {
    with_db(&state, |c| dupes::set_ignored(c, &hash, ignored))
}

#[tauri::command]
async fn review_duplicates(app: AppHandle, keep: i64, remove: Vec<i64>) -> Result<dupes::Review, String> {
    tauri::async_runtime::spawn_blocking(move || dupes::review(&app.state::<AppState>().db, keep, remove))
        .await
        .map_err(err)?
}

/// The one command that changes files: moves copies of `keep` to the OS trash (restorable there), after
/// re-checking byte for byte that they are still identical, and moves their tags, favorite and collections to `keep`.
#[tauri::command]
async fn trash_duplicates(app: AppHandle, keep: i64, remove: Vec<i64>) -> Result<usize, String> {
    let state = app.state::<AppState>();
    let kept = asset(&state, keep)?;
    let mut copies = remove
        .iter()
        .map(|id| asset(&state, *id))
        .collect::<Result<Vec<_>, _>>()?;
    let paths: Vec<(i64, PathBuf)> = copies.iter().map(|a| (a.id, PathBuf::from(&a.path))).collect();
    let keep_path = PathBuf::from(&kept.path);
    tauri::async_runtime::spawn_blocking(move || {
        let (ids, digest) = dupes::trashable((keep, &keep_path), &paths)?;
        copies.retain(|a| ids.contains(&a.id));
        let state = app.state::<AppState>();
        dupes::consolidate(&mut state.db.lock().unwrap(), &kept, &copies, &digest, |copy| {
            trash::delete(&copy.path).map_err(|e| format!("Couldn't move {} to the trash: {e}", copy.name))
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
fn rename_collection(state: State<'_, AppState>, id: i64, name: String) -> Result<String, String> {
    db::rename_collection(&state.db.lock().unwrap(), id, &name)
}

/// `dir/name`, or `dir/stem (2).ext` and so on if that's taken, so copies never overwrite anything.
fn free_path(dir: &Path, name: &str) -> PathBuf {
    let p = Path::new(name);
    let stem = p
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_default();
    let ext = p
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();
    (1..)
        .map(|n| {
            if n == 1 {
                dir.join(name)
            } else {
                dir.join(format!("{stem} ({n}){ext}"))
            }
        })
        .find(|c| !c.exists())
        .unwrap()
}

fn copy_plan(app: &AppHandle, ids: &[i64], dest: &Path, tree: bool, models: bool) -> Result<copy::Plan, String> {
    let state = app.state::<AppState>();
    if models {
        return copy::model_plan(&state.db, ids, dest);
    }
    let files = with_db(&state, |c| db::assets(c, Some(ids)))?;
    copy::plan(&files, ids, dest, tree)
}

#[tauri::command]
async fn preview_copy(
    app: AppHandle,
    ids: Vec<i64>,
    dest: String,
    tree: bool,
    models: Option<bool>,
) -> Result<copy::Plan, String> {
    tauri::async_runtime::spawn_blocking(move || copy_plan(&app, &ids, Path::new(&dest), tree, models.unwrap_or(false)))
        .await
        .map_err(err)?
}

#[tauri::command]
fn cancel_copy(state: State<'_, AppState>, token: String) {
    state.copies.cancel(&token);
}

/// The desktop confirms the preview token. Agent calls retain their existing flat, copy-only behavior.
#[tauri::command]
async fn copy_collection(
    app: AppHandle,
    ids: Vec<i64>,
    dest: String,
    tree: Option<bool>,
    token: Option<String>,
    models: Option<bool>,
    credits: Option<String>,
) -> Result<copy::ResultSummary, String> {
    let job = app.state::<AppState>().copies.start(token.as_deref())?;
    tauri::async_runtime::spawn_blocking(move || {
        let dest = Path::new(&dest);
        let state = app.state::<AppState>();
        let plan = copy_plan(&app, &ids, dest, tree.unwrap_or(false), models.unwrap_or(false))?;
        copy::execute_job(plan, dest, token, credits, &state.db, &job.cancel)
    })
    .await
    .map_err(err)?
}

/// The files an export wrote and the frames that failed.
type Saved = (Vec<PathBuf>, Vec<String>);

/// Saves frame `i` of `count` to `dest` as `<stem>_000.png`, `<stem>_001.png`… (wider numbers past 1000 frames, so
/// names sort) and records it in `out`. With `skip_empty`, a fully transparent frame is left out (the others keep their
/// numbers). Never replaces a file.
fn save_frame(
    frame: &image::DynamicImage,
    i: u32,
    count: u32,
    stem: &str,
    skip_empty: bool,
    dest: &Path,
    out: &mut Saved,
) {
    use image::GenericImageView;
    if skip_empty && frame.pixels().all(|(.., p)| p[3] == 0) {
        return;
    }
    let digits = (count - 1).max(1).ilog10() as usize + 1;
    let name = format!("{stem}_{i:0w$}.png", w = digits.max(3));
    let target = free_path(dest, &name);
    let r = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)
        .map_err(err)
        .and_then(|f| {
            frame
                .write_to(&mut std::io::BufWriter::new(f), image::ImageFormat::Png)
                .map_err(|e| {
                    let _ = std::fs::remove_file(&target); // our own half-written file
                    err(e)
                })
        });
    match r {
        Ok(()) => out.0.push(target),
        Err(e) => out.1.push(format!("{name}: {e}")),
    }
}

/// Saves each cell of a `cols`×`rows` grid over `img` with `save_frame`, in reading order. Frames are
/// floor(width / cols) × floor(height / rows), as in the sprite view, so a remainder is dropped.
fn write_frames(img: &image::DynamicImage, stem: &str, cols: u32, rows: u32, skip_empty: bool, dest: &Path) -> Saved {
    let (fw, fh) = (img.width() / cols, img.height() / rows);
    let mut out = Saved::default();
    for i in 0..cols * rows {
        let frame = img.crop_imm((i % cols) * fw, (i / cols) * fh, fw, fh);
        save_frame(&frame, i, cols * rows, stem, skip_empty, dest, &mut out);
    }
    out
}

/// Saves each of the `count` frames of an Aseprite file (its bytes), flattened at full size, with `save_frame`. Frames
/// are drawn and saved one at a time. An error before the first frame is returned; a later one joins the failures.
fn write_aseprite_frames(bytes: &[u8], count: u32, stem: &str, skip_empty: bool, dest: &Path) -> Result<Saved, String> {
    let mut out = Saved::default();
    let mut i = 0;
    if let Err(e) = aseprite::each_frame(bytes, |frame| {
        save_frame(
            &image::DynamicImage::ImageRgba8(frame),
            i,
            count,
            stem,
            skip_empty,
            dest,
            &mut out,
        );
        i += 1;
    }) {
        if i == 0 {
            return Err(e);
        }
        out.1.push(e);
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExportResult {
    written: usize,
    failed: Vec<String>,
    /// The first frame written, to show in the file manager.
    first: Option<String>,
}

/// Saves each frame of a sprite sheet as its own PNG in `dest`, cut from the original file (not the size-capped
/// preview). A multi-frame Aseprite file saves its own frames instead, and `cols` and `rows` are ignored. The original
/// is only read.
#[tauri::command]
async fn export_frames(
    state: State<'_, AppState>,
    id: i64,
    cols: u32,
    rows: u32,
    skip_empty: bool,
    dest: String,
) -> Result<ExportResult, String> {
    let a = asset(&state, id)?;
    if !kind::decodable(&a.ext) {
        return Err(format!("Mimikit can't cut frames from .{} files.", a.ext));
    }
    let dest = PathBuf::from(dest);
    if !dest.is_dir() {
        return Err(format!("{} is not a folder.", dest.display()));
    }
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    let (written, failed) = tauri::async_runtime::spawn_blocking(move || {
        let stem = Path::new(&a.name)
            .file_stem()
            .map_or("frame".into(), |s| s.to_string_lossy().into_owned());
        if matches!(a.ext.as_str(), "ase" | "aseprite") {
            let bytes = std::fs::read(&a.path).map_err(err)?;
            let count = aseprite::durations(&bytes).len() as u32;
            if count > 1 {
                return write_aseprite_frames(&bytes, count, &stem, skip_empty, &dest);
            }
        }
        let img = thumbs::decode(Path::new(&a.path), &a.ext)?;
        if cols == 0 || rows == 0 || cols > img.width() || rows > img.height() {
            return Err(format!(
                "A {cols}×{rows} grid doesn't fit this {}×{} image.",
                img.width(),
                img.height()
            ));
        }
        Ok(write_frames(&img, &stem, cols, rows, skip_empty, &dest))
    })
    .await
    .map_err(err)??;
    Ok(ExportResult {
        written: written.len(),
        failed,
        first: written.first().map(|p| p.display().to_string()),
    })
}

/// Shows a file or folder in the system file manager (selected in its parent). Never opens or runs it.
#[tauri::command]
fn reveal_path(app: AppHandle, path: String) -> Result<(), String> {
    if !Path::new(&path).exists() {
        return Err(format!("{path} no longer exists."));
    }
    app.opener().reveal_item_in_dir(path).map_err(err)
}

fn sidebar_folder(root: &str, relative: &str) -> Result<PathBuf, String> {
    // Only the root has an empty path. A nested drive prefix must never
    // replace the root when abs_path pushes each component.
    let path = if relative.is_empty() {
        PathBuf::from(root)
    } else {
        if relative
            .split('/')
            .any(|part| Path::new(part).file_name() != Some(part.as_ref()))
        {
            return Err(format!("{relative} is not a folder."));
        }
        db::abs_path(root, relative)
    };
    match path.metadata() {
        Ok(m) if m.is_dir() => Ok(path),
        Ok(_) => Err(format!("{} is not a folder.", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(format!("{} no longer exists.", path.display())),
        Err(e) => Err(err(e)),
    }
}

#[tauri::command]
async fn reveal_folder(app: AppHandle, root_id: i64, relative: String) -> Result<(), String> {
    // An offline volume can stall a stat. Never hold the catalog lock or the UI thread for it.
    tauri::async_runtime::spawn_blocking(move || {
        let root = with_db(&app.state::<AppState>(), |c| db::root(c, root_id))?;
        app.opener()
            .reveal_item_in_dir(sidebar_folder(&root.path, &relative)?)
            .map_err(err)
    })
    .await
    .map_err(err)?
}

// A saved row is not proof that the source is still present. Check on a worker
// after releasing the database lock, including while a volume is being scanned.
fn checked_source(a: Asset) -> Result<String, String> {
    if !scan::matches_stamp(Path::new(&a.path), a.size, a.mtime) {
        return Err("The source is unavailable or has changed. Reconnect the folder and rescan.".into());
    }
    Ok(a.path)
}

#[tauri::command(async)]
fn drag_sources(state: State<'_, AppState>, ids: Vec<i64>) -> Result<Vec<String>, String> {
    let files = with_db(&state, |c| db::assets(c, Some(&ids)))?;
    let mut by_id: HashMap<_, _> = files.into_iter().map(|a| (a.id, a)).collect();
    ids.into_iter()
        .map(|id| checked_source(by_id.remove(&id).ok_or("Asset no longer available")?))
        .collect()
}

#[tauri::command(async)]
fn reveal(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<(), String> {
    app.opener()
        .reveal_item_in_dir(checked_source(asset(&state, id)?)?)
        .map_err(err)
}

/// Opens in the default app. Refused for unknown file types, which could be programs or scripts.
#[tauri::command(async)]
fn open_default(app: AppHandle, state: State<'_, AppState>, id: i64) -> Result<(), String> {
    let a = asset(&state, id)?;
    if !preview_app::can_open_default(&a.ext) {
        return Err("Mimikit only opens known asset types. Use Show in folder instead.".into());
    }
    app.opener().open_path(checked_source(a)?, None::<&str>).map_err(err)
}

/// Whether this install can update itself from the feed: Windows x64, macOS (one universal build) and the Linux
/// AppImage. Anything else would get a missing-platform error on every check, so it doesn't check at all.
#[tauri::command]
fn app_updates_supported() -> bool {
    if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        // AppImages set APPIMAGE to their own path; a .deb install is the package manager's to update.
        return std::env::var_os("APPIMAGE").is_some();
    }
    cfg!(any(
        all(target_os = "windows", target_arch = "x86_64"),
        target_os = "macos"
    ))
}

#[tauri::command]
fn drag_icon(state: State<'_, AppState>) -> String {
    state.drag_icon.display().to_string()
}

#[tauri::command]
fn ignored_folders(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    with_db(&state, db::ignored_folders)
}

/// Saves the user's ignored folder names. Scans and file events skip them from now on; rows already indexed under
/// them leave the library on the next rescan.
#[tauri::command]
fn set_ignored_folders(state: State<'_, AppState>, names: Vec<String>) -> Result<Vec<String>, String> {
    let conn = state.db.lock().unwrap();
    let names = db::set_ignored_folders(&conn, &names)?;
    ignore_folders(&names, &state.data_dir);
    Ok(names)
}

/// Saves a copy of the library (tags, ratings, notes, collections, sprite grids, settings) into `dest`. Returns its path.
#[tauri::command]
async fn backup_library(state: State<'_, AppState>, dest: String) -> Result<String, String> {
    let db = state.db_path();
    tauri::async_runtime::spawn_blocking(move || backup::backup_to(&db, Path::new(&dest)))
        .await
        .map_err(err)?
        .map(|p| p.display().to_string())
}

/// Where the automatic backups, and the copies saved before a restore, are kept.
#[tauri::command]
fn backups_folder(state: State<'_, AppState>) -> String {
    state.backups_dir().display().to_string()
}

/// Checks `path` is a library backup, then restarts to swap it in before anything else opens the database.
#[tauri::command]
async fn restore_library(app: AppHandle, state: State<'_, AppState>, path: String) -> Result<(), String> {
    let pending = state.pending_restore();
    tauri::async_runtime::spawn_blocking(move || backup::stage(Path::new(&path), &pending))
        .await
        .map_err(err)??;
    app.restart()
}

/// Whether this launch restored a backup. Answers once.
#[tauri::command]
fn restore_result(state: State<'_, AppState>) -> Result<bool, String> {
    state
        .restored
        .lock()
        .unwrap()
        .take()
        .map(|r| r.map(|()| true))
        .unwrap_or(Ok(false))
}

/// Opens one of the app's web pages in the browser: a fixed list, so the webview can't open arbitrary URLs.
#[tauri::command]
fn open_link(app: AppHandle, link: String) -> Result<(), String> {
    let url = match link.as_str() {
        "releases" => "https://github.com/sanchezrobertodev/mimikit/releases",
        "source" => "https://github.com/sanchezrobertodev/mimikit",
        // Keep this guide and its downloadable sample on the same reviewed revision.
        "first-export" => {
            "https://github.com/sanchezrobertodev/mimikit/blob/2f8b70050340cd497ee28814b7766d96a370c239/docs/first-export.md"
        }
        "bug-report" => "https://github.com/sanchezrobertodev/mimikit/issues/new?template=bug_report.yml",
        "feature-request" => "https://github.com/sanchezrobertodev/mimikit/issues/new?template=feature_request.yml",
        "ko-fi" => "https://ko-fi.com/sanchezrobertodev",
        "anthropic-keys" => "https://platform.claude.com/settings/keys",
        "vc-redist" => "https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist",
        _ => return Err(format!("Unknown link {link}.")),
    };
    app.opener().open_url(url, None::<&str>).map_err(err)
}

/// The app's config and embedded window files, built once for `run` and `mcp`.
fn context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

/// `mimikit mcp`: serves an agent app on stdio, relaying its tool calls to the running Mimikit (mcp.rs).
pub fn mcp() {
    // The folder Tauri's app_data_dir() is, which the relay can't ask Tauri for without starting an app.
    let Some(dir) = dirs::data_dir().map(|d| d.join(&context().config().identifier)) else {
        eprintln!("mimikit mcp: no data folder");
        std::process::exit(1);
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build();
    if let Err(e) = runtime.map_err(Into::into).and_then(|r| r.block_on(mcp::serve(dir))) {
        eprintln!("mimikit mcp: {e}");
        std::process::exit(1);
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let launch = timings::start();
    let builder = tauri::Builder::default();
    #[cfg(windows)]
    let builder = builder
        // Acquire the instance lock before starting the database, watchers or any other plugins.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Err(error) = tray::restore(app) {
                eprintln!("Restore Mimikit: {error}");
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .manage(tray::SummonShortcut::default());
    builder
        .manage(bridge::Bridge::default())
        .manage(document::browser::Browser::default())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            #[cfg(windows)]
            tray::listen(app.handle());
            let data = app.path().app_data_dir()?;
            let cache = app.path().app_cache_dir()?;
            let thumbs_dir = cache.join("thumbs");
            let previews_dir = cache.join("previews");
            let backups = data.join("backups");
            for d in [&data, &thumbs_dir, &previews_dir, &backups] {
                std::fs::create_dir_all(d)?;
            }
            let drag_icon = cache.join("drag-icon.png");
            if !drag_icon.exists() {
                image::RgbaImage::from_pixel(48, 48, image::Rgba([34, 197, 94, 255])).save(&drag_icon)?;
            }
            app.asset_protocol_scope().allow_file(&drag_icon)?;

            let db_path = data.join("asset-den.db");
            let restored = match backup::apply_pending(&db_path, &data.join("restore.db"), &backups) {
                Ok(false) => None,
                r => Some(r.map(|_| ())),
            };
            let mut conn = db::open_library(&db_path, Some(&backups)).map_err(std::io::Error::other)?;
            if matches!(restored, Some(Ok(()))) {
                startup::invalidate_workspace(&conn)?;
            }
            dupes::journal::recover(&mut conn, matches!(restored, Some(Ok(()))))?;
            db::reclassify(&conn)?;
            meaning::open(&conn, &data, matches!(restored, Some(Ok(()))))?;
            let roots = db::roots(&conn)?;
            // Before the catch-up scans below, so they skip the user's ignored folders too.
            ignore_folders(&db::ignored_folders(&conn)?, &data);
            let mode = refresh::Mode::load(&conn)?;
            let archives = archive::jobs::Jobs::new(cache.join("zip-search-v1.sqlite"));
            let storage = storage::Storage::open(cache, &data, &conn).map_err(std::io::Error::other)?;
            let thumbs_dir = storage.base.join("thumbs");
            let previews_dir = storage.base.join("previews");
            app.asset_protocol_scope().allow_directory(&thumbs_dir, true)?;
            app.asset_protocol_scope().allow_directory(&previews_dir, true)?;
            app.manage(AppState {
                storage,
                db: Mutex::new(conn),
                copies: receipts::Jobs::default(),
                thumbs_dir,
                previews_dir,
                preview_generation: std::sync::RwLock::new(0),
                drag_icon,
                // One decode per core (2 to 8): the frontend only sends what's on screen, so use the CPU for it.
                thumb_permits: tokio::sync::Semaphore::new(
                    std::thread::available_parallelism().map_or(4, |n| n.get().clamp(2, 8)),
                ),
                watchers: Mutex::new(HashMap::new()),
                scanning: Mutex::new(HashSet::new()),
                background: Mutex::new(background::Queue::new(mode)),
                archives,
                archive_view: archive::browse::Browser::default(),
                maintenance: maintenance::Maintenance::default(),
                seq: AtomicU64::new(0),
                duplicates: dupes::Cache::default(),
                data_dir: data,
                restored: Mutex::new(restored),
            });
            std::thread::spawn(move || {
                low_priority();
                if let Err(e) = backup::auto(&db_path, &backups) {
                    eprintln!("Automatic backup failed: {e}");
                }
            });
            refresh::start(app.handle(), roots, mode);
            storage::start(app.handle());
            // Batches sent before Mimikit closed are collected now.
            tagging::start(app.handle());
            meaning::resume(app.handle());
            launch.finish("launch.setup", 1);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            #[cfg(windows)]
            tray::hide_to_tray,
            #[cfg(windows)]
            tray::set_summon_shortcut,
            list_roots,
            folder_state::folder_state,
            folder_state::update_folder,
            add_root,
            remove_root,
            rescan,
            refresh::refresh_mode,
            archive::jobs::archive_action,
            archive::jobs::archive_status,
            archive::jobs::archive_search,
            archive::browse::archive_folder,
            archive::browse::archive_preview,
            archive::browse::documents::archive_document,
            archive::browse::archive_cancel_preview,
            archive::browse::archive_close,
            archive::browse::archive_valid,
            archive::browse::extract::archive_plan,
            archive::browse::extract::archive_extract,
            archive::browse::imports::pending_imports,
            archive::browse::imports::review_import,
            archive::browse::imports::accept_import,
            archive::browse::imports::dismiss_import,
            archive::browse::imports::pack_origin,
            refresh::set_refresh_mode,
            prioritize_root,
            cancel_scan,
            check_relink,
            relink_root,
            list_assets,
            startup::startup_page,
            startup::workspace_id,
            drag_sources,
            preview_cache::thumbnail_lookup,
            preview_cache::thumbnail,
            preview_cache::save_thumbnail,
            preview,
            playable_audio,
            aseprite_frames,
            document::read_text,
            document::browser::run_browser,
            document::browser::stop_browser,
            document::pictures::html_images,
            document::read_pdf,
            document::document_reference,
            inspection::environment_pixels,
            inspection::layers::inspect_layers,
            set_favorite,
            set_rating,
            list_licenses,
            save_license,
            write_credits,
            list_projects,
            register_project,
            forget_project,
            relink_project,
            project_items,
            set_shortlist,
            project_history,
            compare_export,
            check_godot,
            list_packs,
            archive::compare::compare_packs,
            create_pack,
            update_pack,
            delete_pack,
            missing_count,
            missing_page,
            preview_missing,
            cancel_missing,
            relink_asset,
            forget_missing,
            list_notes,
            set_note,
            add_tag,
            remove_tag,
            tag_groups,
            create_tag_group,
            rename_tag_group,
            delete_tag_group,
            move_tag_group,
            set_tag_group,
            rename_tags,
            delete_tags,
            restore_tags,
            get_sprite_sheet,
            set_sprite_sheet,
            list_collections,
            create_collection,
            set_collection_rule,
            delete_collection,
            set_in_collection,
            find_duplicates,
            image_colors,
            find_similar,
            analysis_status,
            analyse_images,
            pause_analysis,
            cancel_analysis,
            set_keep_analysed,
            set_duplicate_ignored,
            review_duplicates,
            trash_duplicates,
            rename_collection,
            preview_copy,
            copy_collection,
            cancel_copy,
            export_frames,
            reveal,
            reveal_path,
            reveal_folder,
            open_default,
            preview_app::preview_app,
            blend::blend_info,
            blend::blend_companion,
            blend::workbench::generate_blend_preview,
            blend::workbench::cancel_blend_preview,
            drag_icon,
            app_updates_supported,
            ignored_folders,
            set_ignored_folders,
            storage::storage_report,
            storage::storage_limit,
            storage::storage_review,
            storage::storage_apply,
            storage::location::relocate_cache,
            storage::compact_library,
            backup_library,
            backups_folder,
            restore_library,
            restore_result,
            open_link,
            bridge::set_agent_bridge,
            bridge::agent_reply,
            bridge::relays_alive,
            ai::api_key_status,
            ai::set_api_key,
            ai::remove_api_key,
            ai::ask_search,
            tagging::suggest_tags,
            tagging::tagging_asked,
            tagging::tagging_status,
            tagging::cancel_tagging,
            tagging::accept_suggestions,
            tagging::reject_suggestions,
            tagging::ai_tag_count,
            tagging::remove_ai_tags,
            meaning::meaning_status,
            meaning::meaning_enable,
            meaning::meaning_pause,
            meaning::meaning_cancel,
            meaning::meaning_disable,
            meaning::meaning_scores,
            meaning::meaning_related,
            meaning::meaning_window,
            meaning::meaning_drawn
        ])
        .run(context())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    #[test]
    fn reveal_sidebar_roots_and_nested_directories_only() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let nested = root.join("Art pack").join("森");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(root.join("file.zip"), b"").unwrap();
        let resolve = |path: &str| super::sidebar_folder(root.to_str().unwrap(), path);
        assert_eq!(resolve("").unwrap(), root);
        assert_eq!(resolve("Art pack/森").unwrap(), nested);
        for path in ["..", "Art pack/..", "/Art pack", "Art pack//森", "file.zip", "gone"] {
            assert!(resolve(path).is_err(), "{path}");
        }
    }

    #[test]
    fn snapshot_and_filtered_reads_agree() {
        let db = crate::db::open_memory();
        db.execute_batch(
            "INSERT INTO roots (id, path) VALUES (7, '');
             INSERT INTO assets (id, root_id, rel_path, name, ext, kind, size, mtime, replacement, width, height, favorite)
             VALUES (2, 7, 'Tile 2.png', 'Tile 2.png', 'png', 'image', 4100, 500, -12, 32, 48, 1),
                    (9, 7, '音.ogg', '音.ogg', 'ogg', 'audio', 6000, 300, NULL, NULL, NULL, 0);
             INSERT INTO asset_tags VALUES (2, 'sand');
             UPDATE assets SET first_indexed = 1200 WHERE id = 2;
             INSERT INTO tag_suggestions VALUES (2, 'tile');
             INSERT INTO asset_meta (asset_id, rating) VALUES (2, 4);
             INSERT INTO audio_info VALUES (9, 6000, 300, 1700, 44100, 2, NULL);",
        )
        .unwrap();
        let mut rows = crate::db::assets(&db, None).unwrap();
        rows.sort_by_key(|a| a.id);
        let (mut selected, removed) = crate::db::delta(&db, &[9, 7, 2, 2]).unwrap();
        selected.sort_by_key(|a| a.id);
        assert_eq!(removed, [7]);
        assert_eq!(
            serde_json::to_value(selected).unwrap(),
            serde_json::to_value(&rows).unwrap()
        );
        assert!(crate::db::assets(&db, Some(&[])).unwrap().is_empty());

        // The frontend decodes this same fixture in delta.test.ts.
        let expected: serde_json::Value =
            serde_json::from_str(include_str!("../../src/lib/asset-snapshot.test.json")).unwrap();
        assert_eq!(
            serde_json::to_value(super::AssetList { seq: 37, rows }).unwrap(),
            expected
        );
    }

    #[test]
    fn copies_never_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let (src, dest) = (dir.path().join("src"), dir.path().join("dest"));
        std::fs::create_dir_all(&src).unwrap();
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(src.join("hero.png"), "new").unwrap();
        std::fs::write(dest.join("hero.png"), "old").unwrap();
        let a = crate::db::Asset {
            id: 1,
            root_id: 1,
            rel_path: "hero.png".into(),
            path: src.join("hero.png").display().to_string(),
            name: "hero.png".into(),
            ext: "png".into(),
            kind: "image".into(),
            size: 3,
            mtime: src
                .join("hero.png")
                .metadata()
                .unwrap()
                .modified()
                .unwrap()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64,
            cache_stamp: 0,
            first_indexed: None,
            width: None,
            height: None,
            favorite: false,
            tags: vec![],
            suggested: vec![],
            rating: 0,
            duration_ms: None,
            sample_rate: None,
            channels: None,
            bits: None,
        };
        let files = [
            a.clone(),
            crate::db::Asset {
                id: 2,
                root_id: 2,
                ..a.clone()
            },
        ];
        let plan = super::copy::plan(&files, &[1, 2, 404], &dest, false).unwrap();
        let result = super::copy::execute(plan, &dest, None, None).unwrap();
        assert_eq!((result.copied, result.failed.len()), (2, 1));
        assert_eq!(std::fs::read_to_string(dest.join("hero.png")).unwrap(), "old");
        assert_eq!(std::fs::read_to_string(dest.join("hero (2).png")).unwrap(), "new");
        assert!(dest.join("hero (3).png").exists());

        let plan = super::copy::plan(&files, &[1, 2], &dest, true).unwrap();
        let token = plan.token.clone();
        assert!(!dest.join("src (1)").exists());
        assert!(super::copy::execute(plan, &dest, Some("stale".into()), None).is_err());
        let plan = super::copy::plan(&files, &[1, 2], &dest, true).unwrap();
        let result = super::copy::execute(plan, &dest, Some(token), None).unwrap();
        assert_eq!(result.copied, 2);
        for id in [1, 2] {
            assert_eq!(
                std::fs::read_to_string(dest.join(format!("src ({id})/hero.png"))).unwrap(),
                "new"
            );
        }

        let plan = super::copy::plan(&files, &[1], &dest, false).unwrap();
        std::fs::write(src.join("hero.png"), "changed").unwrap();
        let result = super::copy::execute(plan, &dest, None, None).unwrap();
        assert_eq!(result.failed.len(), 1);
        assert!(!dest.join("hero (4).png").exists());

        std::fs::write(src.join("hero.png"), "alt").unwrap();
        std::fs::File::options()
            .write(true)
            .open(src.join("hero.png"))
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1234567))
            .unwrap();
        let stale = super::copy::plan(&files, &[1], &dest, false).unwrap();
        assert_eq!(super::copy::execute(stale, &dest, None, None).unwrap().failed.len(), 1);
        std::fs::write(src.join("hero.png"), "changed").unwrap();

        let unsafe_path = crate::db::Asset {
            rel_path: "../escape.png".into(),
            size: 7,
            ..a
        };
        let plan = super::copy::plan(&[unsafe_path], &[1], &dest, true).unwrap();
        assert_eq!(super::copy::execute(plan, &dest, None, None).unwrap().copied, 0);
        assert!(!dir.path().join("escape.png").exists());
    }

    #[test]
    fn frames_are_cut_and_never_overwrite() {
        use image::{DynamicImage, Rgba, RgbaImage};
        let dir = tempfile::tempdir().unwrap();
        // 3×2 grid of 10×8 frames plus a 2px / 1px remainder; frame 4 is fully transparent.
        let mut img = RgbaImage::from_pixel(32, 17, Rgba([200, 0, 0, 255]));
        for y in 8..16 {
            for x in 10..20 {
                img.put_pixel(x, y, Rgba([0, 0, 0, 0]));
            }
        }
        let img = DynamicImage::ImageRgba8(img);
        std::fs::write(dir.path().join("hero_000.png"), "old").unwrap();

        let (written, failed) = super::write_frames(&img, "hero", 3, 2, false, dir.path());
        assert_eq!((written.len(), failed.len()), (6, 0));
        assert_eq!(written[0], dir.path().join("hero_000 (2).png"));
        assert_eq!(std::fs::read_to_string(dir.path().join("hero_000.png")).unwrap(), "old");
        let first = image::open(dir.path().join("hero_000 (2).png")).unwrap();
        assert_eq!((first.width(), first.height()), (10, 8));
        let empty = image::open(dir.path().join("hero_004.png")).unwrap().to_rgba8();
        assert!(empty.pixels().all(|p| p[3] == 0));

        // Skipping empty frames leaves out frame 4; the rest go next to the first export.
        let (written, _) = super::write_frames(&img, "hero", 3, 2, true, dir.path());
        assert_eq!(written.len(), 5);
        assert!(dir.path().join("hero_005 (2).png").exists() && !dir.path().join("hero_004 (2).png").exists());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 12);

        // Big grids get wider numbers so names sort.
        let (written, _) = super::write_frames(&img, "big", 32, 17, false, dir.path());
        assert_eq!(written.len(), 544);
        assert!(dir.path().join("big_543.png").exists());
        let (written, _) = super::write_frames(&DynamicImage::new_rgba8(100, 20), "wide", 100, 20, false, dir.path());
        assert_eq!(written.len(), 2000);
        assert!(dir.path().join("wide_1999.png").exists() && dir.path().join("wide_0000.png").exists());
    }

    #[test]
    fn aseprite_frames_are_exported_whole() {
        use crate::aseprite::tests::{animation, cel, layer, linked};
        let dir = tempfile::tempdir().unwrap();
        let red = [255, 0, 0, 255];
        let f = animation(
            3,
            2,
            32,
            0,
            &[
                (&[layer(1, 0, 0, 255), cel(0, 0, 0, 1, 1, &red, true)], 100),
                (&[], 100), // empty
                (&[linked(0, 2, 1, 0)], 100),
                (&[cel(0, 0, 0, 2, 2, &red, false)], 100), // 1 of its 4 pixels: broken
            ],
        );
        let (written, failed) = super::write_aseprite_frames(&f, 4, "walk", false, dir.path()).unwrap();
        assert_eq!(
            (written.len(), failed.len()),
            (3, 1),
            "frames before the broken one are kept"
        );
        let last = image::open(dir.path().join("walk_002.png")).unwrap().to_rgba8();
        assert_eq!(last.dimensions(), (3, 2));
        assert_eq!((last.get_pixel(0, 0).0, last.get_pixel(2, 1).0), ([0; 4], red));

        let (written, _) = super::write_aseprite_frames(&f, 4, "walk", true, dir.path()).unwrap();
        assert_eq!(written.len(), 2);
        assert!(dir.path().join("walk_002 (2).png").exists() && !dir.path().join("walk_001 (2).png").exists());
        assert!(super::write_aseprite_frames(b"\x89PNG\r\n\x1a\n", 2, "x", false, dir.path()).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 5);

        // Cut inside the last frame: the three whole frames are kept, and the missing one is a failure.
        let cut = &f[..f.len() - 10];
        assert_eq!(crate::aseprite::durations(cut).len(), 3);
        let cut_dir = tempfile::tempdir().unwrap();
        let (written, failed) = super::write_aseprite_frames(cut, 3, "cut", false, cut_dir.path()).unwrap();
        assert_eq!((written.len(), failed.len()), (3, 1), "{failed:?}");
        assert!(failed[0].contains("after frame 3 of 4"), "{failed:?}");
    }

    #[test]
    fn folders_overlap_when_one_holds_the_other() {
        let data = "/home/you/.local/share/dev.sanchezroberto.assetden";
        let own = [
            std::path::Path::new(data),
            std::path::Path::new("/home/you/.cache/dev.sanchezroberto.assetden"),
        ];
        assert!(super::not_own_folder("/home/you", own).is_err());
        assert!(super::not_own_folder("/", own).is_err());
        assert!(super::not_own_folder(&format!("{data}/backups/"), own).is_err());
        assert!(super::not_own_folder("/home/you/.cache/dev.sanchezroberto.assetden/previews", own).is_err());
        assert!(super::not_own_folder("/home/you/Pictures", own).is_ok());
        assert!(super::not_own_folder("/home/you/.local/share/dev.sanchezroberto.assetden2", own).is_ok());
    }

    #[test]
    fn read_text_is_capped() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("big.json");
        std::fs::write(&p, "x".repeat(100)).unwrap();
        let t = super::read_capped(&p, 10).unwrap();
        assert_eq!((t.text.len(), t.truncated), (10, true));
        let t = super::read_capped(&p, 100).unwrap();
        assert_eq!((t.text.len(), t.truncated), (100, false));
    }
}
