//! Preview maintenance. Only the two reserved directories are eligible. Paths and
//! cleanup candidates are rebuilt on the host, never supplied by the UI.
mod cards;
pub(crate) mod location;
#[cfg(test)]
mod tests;
use crate::{AppState, backup, db, err, kind, scan, thumbs};
use location::{Config, Location};
use notify_debouncer_full::file_id::get_file_id;
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File},
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    sync::{Mutex, atomic::Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

const MIB: u64 = 1024 * 1024;
const BUSY: &str = "Storage is busy. Try again shortly.";
const CHANGED: &str = "The library or cache changed. Review the cleanup again.";
const UNSAFE: &str = "Choose a separate local folder without links, junctions or library files.";
const LOW_SPACE: &str = "There is not enough free space to complete this operation safely.";

pub struct Storage {
    pub base: PathBuf,
    default: PathBuf,
    location: Location,
    config: Mutex<Config>,
    // Operations serialize independently of normal preview reads.
    operation: Mutex<()>,
    // A path returned this session can still be in a card, drag icon or media player.
    pins: Mutex<HashSet<blake3::Hash>>,
    cards: Mutex<Option<HashMap<PathBuf, Entry>>>,
    journal: PathBuf,
    writer: Mutex<Option<File>>,
    fallback: bool,
}

pub(crate) fn linked(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    m.is_symlink()
}

pub(crate) fn directory(path: &Path) -> Result<(), String> {
    if !path.is_absolute() || path.components().any(|c| c == std::path::Component::ParentDir) {
        return Err(UNSAFE.into());
    }
    for p in path.ancestors() {
        let m = fs::symlink_metadata(p).map_err(err)?;
        if linked(&m) || !m.is_dir() {
            return Err(UNSAFE.into());
        }
    }
    Ok(())
}

fn regular(path: &Path) -> Option<fs::Metadata> {
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_file() && !linked(&meta) && scan::recovery::single_link(path)).then_some(meta)
}

fn hash_name(path: &Path) -> blake3::Hash {
    blake3::hash(path.as_os_str().as_encoded_bytes())
}

fn key(name: &str, thumb: bool) -> bool {
    let Some((stem, ext)) = name.split_once('.') else {
        return false;
    };
    let digest = |s: &str| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase());
    digest(stem)
        && (ext == "png"
            || (!thumb && matches!(ext, "strip.png" | "wav"))
            || (!thumb
                && ext
                    .strip_prefix("blend.")
                    .and_then(|s| s.strip_suffix(".png"))
                    .is_some_and(digest))
            || ext
                .strip_prefix("zip.")
                .and_then(|s| s.strip_suffix(".png"))
                .is_some_and(digest))
}

fn millis(time: SystemTime) -> u64 {
    time.duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64
}

struct Entry {
    path: PathBuf,
    token: String,
    size: u64,
    used: u64,
    thumb: bool,
}

impl Entry {
    fn folder(&self) -> &'static str {
        if !self.thumb {
            "previews"
        } else if self.path.parent().is_some_and(|p| p.ends_with("html")) {
            "thumbs/html"
        } else {
            "thumbs"
        }
    }

    fn read(path: &Path, thumb: bool) -> Option<Self> {
        if !key(path.file_name()?.to_str()?, thumb) {
            return None;
        }
        let meta = regular(path)?;
        let modified = meta.modified().ok()?;
        let id = get_file_id(path).ok()?;
        let size = meta.len();
        let token = blake3::hash(format!("{}:{id:?}:{size}:{modified:?}", hash_name(path)).as_bytes()).to_string();
        Some(Self {
            path: path.to_owned(),
            token,
            size,
            used: millis(modified),
            thumb,
        })
    }
}

// Only opaque fingerprints and timestamps are persisted. A replaced file cannot
// inherit ownership from its old name. A missing journal conservatively keeps orphans.
fn history(journal: &Path) -> HashMap<String, u64> {
    let mut records = HashMap::new();
    if regular(journal).is_some()
        && let Ok(f) = File::open(journal)
    {
        for line in BufReader::new(f).lines().map_while(Result::ok) {
            if let Some((token, time)) = line.split_once(' ')
                && token.len() == 64
                && let Ok(used) = time.parse()
            {
                records.insert(token.to_owned(), used);
            }
        }
    }
    records
}

impl Storage {
    pub fn protect(&self, path: &Path) {
        let mut pins = self.pins.lock().unwrap();
        if !pins.insert(hash_name(path)) {
            return;
        }
        drop(pins);
        // The journal is best effort. Preview display never depends on it.
        if let Some(e) = Entry::read(path, path.starts_with(self.base.join("thumbs"))) {
            self.record(&e);
        }
    }

    fn record(&self, e: &Entry) {
        let mut writer = self.writer.lock().unwrap();
        if writer.is_none() {
            let new = regular(&self.journal).is_none();
            *writer = File::options().create_new(new).append(true).open(&self.journal).ok();
        }
        let Some(file) = writer.as_mut() else { return };
        let _ = file.write_all(format!("{} {}\n", e.token, millis(SystemTime::now())).as_bytes());
    }

    // Bound repeated access records without reading the journal on the startup path.
    fn compact_history(&self) -> Result<(), String> {
        let Some(meta) = regular(&self.journal).filter(|m| m.len() > MIB) else {
            return Ok(());
        };
        let entries = self.inventory()?;
        if meta.len() < entries.len() as u64 * 160 {
            return Ok(());
        }
        let records = history(&self.journal);
        let mut tmp = tempfile::NamedTempFile::new_in(self.journal.parent().unwrap()).map_err(err)?;
        for e in entries {
            if let Some(time) = records.get(&e.token) {
                writeln!(tmp, "{} {}", e.token, time).map_err(err)?;
            }
        }
        let mut writer = self.writer.lock().unwrap();
        if regular(&self.journal).is_some_and(|m| m.len() == meta.len()) {
            *writer = None;
            tmp.into_temp_path().persist(&self.journal).map_err(err)?;
        }
        Ok(())
    }

    fn inventory(&self) -> Result<Vec<Entry>, String> {
        self.location.validate(&self.base)?;
        let mut entries = Vec::new();
        for (folder, thumb) in [("thumbs", true), ("previews", false)] {
            for item in fs::read_dir(self.base.join(folder)).map_err(err)? {
                let path = item.map_err(err)?.path();
                if let Some(entry) = Entry::read(&path, thumb) {
                    entries.push(entry);
                }
            }
        }
        entries.extend(self.card_inventory()?);
        Ok(entries)
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Orphans,
    Trim,
    Clear,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    thumbnails: u64,
    previews: u64,
    database: u64,
    backups: u64,
    compactable: u64,
    limit: u64,
    path: PathBuf,
    custom: bool,
    fallback: bool,
    previous: bool,
    reclaimed: u64,
}

fn space(db: &Connection) -> Result<(u64, u64), String> {
    let pragma = |name| {
        db.pragma_query_value(None, name, |row| row.get::<_, u32>(0).map(u64::from))
            .map_err(err)
    };
    let pages = pragma("page_count")?;
    let free = pragma("freelist_count")?;
    let page = pragma("page_size")?;
    let unused = free * page;
    Ok((
        pages * page,
        if unused >= 64 * MIB && free * 4 >= pages {
            unused
        } else {
            0
        },
    ))
}

fn report(state: &AppState, reclaimed: u64) -> Result<Report, String> {
    let s = &state.storage;
    let rows = s.inventory()?;
    let (database, compactable) = space(&state.db.lock().unwrap())?;
    let backups = fs::read_dir(state.backups_dir())
        .map_err(err)?
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "db"))
        .filter_map(|e| regular(&e.path()))
        .map(|m| m.len())
        .sum();
    let cfg = s.config.lock().unwrap();
    Ok(Report {
        thumbnails: rows.iter().filter(|e| e.thumb).map(|e| e.size).sum(),
        previews: rows.iter().filter(|e| !e.thumb).map(|e| e.size).sum(),
        database,
        backups,
        compactable,
        limit: cfg.limit,
        path: s.base.clone(),
        custom: s.base != s.default,
        fallback: s.fallback,
        previous: cfg.previous.is_some(),
        reclaimed,
    })
}

#[derive(Serialize)]
pub struct Review {
    count: usize,
    bytes: u64,
    protected: u64,
    token: String,
}

struct Plan {
    review: Review,
    files: Vec<Entry>,
}

// Iterate a separate read-only snapshot. Do not hold the UI's catalog mutex for this walk.
fn catalog(
    db: &Connection,
    entries: &[Entry],
    records: &HashMap<String, u64>,
) -> Result<HashMap<String, bool>, String> {
    let mut keys = HashMap::new();
    // A container prefix alone is not proof that the app created a file.
    let mut variants: HashMap<(&str, &str), Vec<&str>> = HashMap::new();
    for e in entries {
        if let Some((prefix, kind)) = e.path.file_name().and_then(|s| s.to_str()).and_then(|s| {
            s.split_once(".zip.")
                .map(|(stem, _)| (stem, "zip"))
                .or_else(|| s.split_once(".blend.").map(|(stem, _)| (stem, "blend")))
        }) && records.contains_key(&e.token)
        {
            variants.entry((prefix, kind)).or_default().push(&e.token);
        }
    }
    let needed: HashMap<_, _> = entries
        .iter()
        // Every HTML card has an ownership record. Never claim a replacement
        // just because its name still matches a catalog revision.
        .filter(|e| e.folder() != "thumbs/html" || records.contains_key(&e.token))
        .filter_map(|e| Some(((e.folder(), e.path.file_name()?.to_str()?), &e.token)))
        .collect();
    let mut stmt = db.prepare("SELECT r.path, coalesce(a.missing_path,a.rel_path), a.ext, a.size, a.cache_stamp, a.missing_path IS NOT NULL
         FROM assets a JOIN roots r ON a.root_id=r.id").map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    while let Some(r) = rows.next().map_err(err)? {
        let path = db::abs_path(
            &r.get::<_, String>(0).map_err(err)?,
            &r.get::<_, String>(1).map_err(err)?,
        );
        let (size, stamp) = (r.get(3).map_err(err)?, r.get(4).map_err(err)?);
        let path = path.to_string_lossy();
        let ext: String = r.get(2).map_err(err)?;
        let missing: bool = r.get(5).map_err(err)?;
        let kind = kind::kind_of(&ext);
        let name = if kind == "font" {
            thumbs::sample_name(&path, size, stamp)
        } else {
            thumbs::cache_name(&path, size, stamp)
        };
        let mut accept = |thumb: bool, name: &str| {
            let folder = if !thumb {
                "previews"
            } else if matches!(ext.as_str(), "htm" | "html") {
                "thumbs/html"
            } else {
                "thumbs"
            };
            if let Some(&token) = needed.get(&(folder, name)) {
                *keys.entry(token.clone()).or_insert(false) |= missing;
            }
        };
        if kind::drawable(&ext) || matches!(kind, "font" | "model" | "video") || matches!(ext.as_str(), "html" | "htm")
        {
            accept(true, &name);
        }
        if kind::drawable(&ext) {
            accept(false, &name);
        }
        if matches!(ext.as_str(), "ase" | "aseprite") {
            accept(false, &format!("{}.strip.png", &name[..32]));
        }
        if kind::needs_wav(&ext) {
            accept(false, &format!("{}.wav", &name[..32]));
        }
        if matches!(ext.as_str(), "zip" | "blend")
            && let Some(tokens) = variants.get(&(&name[..32], ext.as_str()))
        {
            for token in tokens {
                keys.insert((*token).to_owned(), missing);
            }
        }
    }
    Ok(keys)
}

fn plan(
    mode: Mode,
    limit: u64,
    mut entries: Vec<Entry>,
    keys: &HashMap<String, bool>,
    records: &HashMap<String, u64>,
    pins: &HashSet<blake3::Hash>,
) -> Plan {
    let mut total = entries.iter().map(|e| e.size).sum::<u64>();
    let mut protected = 0;
    let mut files = Vec::new();
    let mut hash = blake3::Hasher::new();
    hash.update(format!("{mode:?}:{limit}").as_bytes());
    entries.sort_by(|a, b| (a.used, &a.token).cmp(&(b.used, &b.token)));
    for e in entries {
        let current = keys.get(&e.token);
        // Legacy previews can be identified by the exact catalog key. An orphan also needs
        // an independent record that Mimikit served this very file.
        if pins.contains(&hash_name(&e.path))
            || current == Some(&true)
            || (current.is_none() && !records.contains_key(&e.token))
        {
            protected += e.size;
            continue;
        }
        if (mode == Mode::Trim && (limit == 0 || total <= limit)) || (mode == Mode::Orphans && current.is_some()) {
            continue;
        }
        total -= e.size;
        hash.update(e.token.as_bytes());
        files.push(e);
    }
    Plan {
        review: Review {
            count: files.len(),
            bytes: files.iter().map(|e| e.size).sum(),
            protected,
            token: hash.finalize().to_string(),
        },
        files,
    }
}

impl Entry {
    fn unchanged(&self) -> bool {
        Self::read(&self.path, self.thumb).is_some_and(|e| e.token == self.token)
    }
}

fn snapshot(state: &AppState) -> Result<Connection, String> {
    Connection::open_with_flags(state.db_path(), OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(err)
}

fn managed(state: &AppState) -> Result<Vec<Entry>, String> {
    let s = &state.storage;
    let mut entries = s.inventory()?;
    let records = history(&s.journal);
    let keys = catalog(&snapshot(state)?, &entries, &records)?;
    entries.retain_mut(|e| {
        if let Some(&used) = records.get(&e.token) {
            e.used = used;
            true
        } else {
            keys.contains_key(&e.token)
        }
    });
    Ok(entries)
}

fn check_roots(state: &AppState) -> Result<(), String> {
    let (roots, paths) = {
        let c = state.db.lock().unwrap();
        (db::roots(&c).map_err(err)?, location::protected(&c)?)
    };
    if paths.iter().any(|p| location::intersects(p, &state.storage.base)) {
        return Err(UNSAFE.into());
    }
    for root in roots {
        if matches!(
            state.background.lock().unwrap().status(root.id),
            crate::Availability::Offline | crate::Availability::Incomplete
        ) || fs::read_dir(&root.path).is_err()
        {
            return Err("Reconnect offline folders and rescan before cleaning previews.".into());
        }
    }
    Ok(())
}

fn prepare(state: &AppState, mode: Mode) -> Result<Plan, String> {
    let s = &state.storage;
    check_roots(state)?;
    let mut entries = s.inventory()?;
    let records = history(&s.journal);
    let keys = catalog(&snapshot(state)?, &entries, &records)?;
    for e in &mut entries {
        if let Some(&used) = records.get(&e.token) {
            e.used = used;
        }
    }
    let limit = s.config.lock().unwrap().limit;
    let pins = s.pins.lock().unwrap().clone();
    Ok(plan(mode, limit, entries, &keys, &records, &pins))
}

// Never recurse or delete by extension alone. Recheck the directory identities, the file
// identity, modification time, length and pin immediately before removing an entry.
fn remove(s: &Storage, files: &[Entry]) -> u64 {
    let mut bytes = 0;
    for e in files {
        if s.location.validate(&s.base).is_err() {
            break;
        }
        if e.folder() == "thumbs/html" && directory(e.path.parent().unwrap()).is_err() {
            continue;
        }
        if !s.pins.lock().unwrap().contains(&hash_name(&e.path)) && e.unchanged() && fs::remove_file(&e.path).is_ok() {
            if e.folder() == "thumbs/html"
                && let Some(index) = s.cards.lock().unwrap().as_mut()
            {
                index.remove(&e.path);
            }
            bytes += e.size;
        }
    }
    bytes
}

fn remove_batch(s: &Storage, files: &[Entry], mode: Mode, generation: &mut u64) -> u64 {
    // Selective cleanup skips every path already served. A queued miss may still
    // finish after eviction. Only an explicit clear cancels outstanding renders.
    if mode == Mode::Clear {
        *generation += 1;
    }
    remove(s, files)
}

fn apply(state: &AppState, mode: Mode, confirmed: Option<&str>) -> Result<u64, String> {
    let seq = state.seq.load(Ordering::SeqCst);
    let candidate = prepare(state, mode)?;
    if confirmed.is_some_and(|token| token != candidate.review.token) {
        return Err(CHANGED.into());
    }
    check_roots(state)?;
    let mut reclaimed = 0;
    for batch in candidate.files.chunks(16) {
        // Let visible previews take priority and count only completed removals.
        let Ok(mut generation) = state.preview_generation.try_write() else {
            if reclaimed == 0 {
                return Err(BUSY.into());
            }
            break;
        };
        if state.seq.load(Ordering::SeqCst) != seq {
            if reclaimed == 0 {
                return Err(CHANGED.into());
            }
            break;
        }
        reclaimed += remove_batch(&state.storage, batch, mode, &mut generation);
    }
    Ok(reclaimed)
}

async fn worker<T: Send + 'static>(
    app: AppHandle,
    run: impl FnOnce(&AppState) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _op = state.storage.operation.try_lock().map_err(|_| BUSY)?;
        run(&state)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn storage_report(app: AppHandle) -> Result<Report, String> {
    worker(app, |state| report(state, 0)).await
}

#[tauri::command]
pub async fn storage_limit(app: AppHandle, limit: u64) -> Result<Report, String> {
    worker(app, move |state| {
        let mut config = state.storage.config.lock().unwrap();
        let mut next = config.clone();
        if ![0, 128, 512, 1024, 4096, 16384].contains(&limit) {
            return Err("Unknown disk limit".into());
        }
        next.limit = limit * MIB;
        next.save(&state.data_dir)?;
        *config = next;
        drop(config);
        report(state, 0)
    })
    .await
}

#[tauri::command]
pub async fn storage_review(app: AppHandle, mode: Mode) -> Result<Review, String> {
    worker(app, move |state| Ok(prepare(state, mode)?.review)).await
}

#[tauri::command]
pub async fn storage_apply(app: AppHandle, mode: Mode, token: String) -> Result<Report, String> {
    worker(app, move |state| report(state, apply(state, mode, Some(&token))?)).await
}

fn compact(db: &Connection, path: &Path, backups: &Path, free: u64) -> Result<u64, String> {
    let (size, unused) = space(db)?;
    if unused == 0 {
        return Err(CHANGED.into());
    }
    // Space for backup, rebuild and journal. Recheck after the verified backup.
    if free < size.saturating_mul(3) {
        return Err(LOW_SPACE.into());
    }
    backup::before_cleanup(path, backups)?;
    if location::available(backups)? < size.saturating_mul(2) {
        return Err(LOW_SPACE.into());
    }
    db.execute_batch("VACUUM; PRAGMA wal_checkpoint(TRUNCATE)")
        .map_err(err)?;
    Ok(size.saturating_sub(space(db)?.0))
}

#[tauri::command]
pub async fn compact_library(app: AppHandle) -> Result<Report, String> {
    worker(app, |state| {
        if !state.scanning.lock().unwrap().is_empty() {
            return Err(BUSY.into());
        }
        let free = location::available(&state.data_dir)?;
        let reclaimed = compact(&state.db.lock().unwrap(), &state.db_path(), &state.backups_dir(), free)?;
        report(state, reclaimed)
    })
    .await
}

// An opt-in soft limit. Delay the maintenance pass until after startup. Never
// displace previews this session is using, even if that leaves the cache over budget.
pub fn start(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        crate::low_priority();
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
            let state = app.state::<AppState>();
            if let Ok(_op) = state.storage.operation.try_lock() {
                let _ = state.storage.compact_history();
                let limit = state.storage.config.lock().unwrap().limit;
                if limit > 0
                    && state.scanning.lock().unwrap().is_empty()
                    && state
                        .storage
                        .inventory()
                        .is_ok_and(|v| v.iter().map(|e| e.size).sum::<u64>() > limit)
                {
                    let _ = apply(&state, Mode::Trim, None);
                }
            }
            std::thread::sleep(std::time::Duration::from_secs(29 * 60));
        }
    });
}
