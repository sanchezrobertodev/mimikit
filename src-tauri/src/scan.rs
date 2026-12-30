//! Keeps the `assets` table in step with the files under a root. Only ever reads the files.

pub(crate) mod recovery;
mod visited;

use std::fs::Metadata;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::UNIX_EPOCH;

use rusqlite::{Connection, OptionalExtension, Result, params};
use walkdir::WalkDir;

use crate::db::abs_path;
use crate::kind::{DECODABLE, decodable_sql, ignored_dir, ignored_name, ignored_rel, kind_of};

/// `path` relative to `root`, with `/` separators. None when it's outside the root or ignored.
pub fn rel_of(root: &Path, path: &Path) -> Option<String> {
    relative(root, path, || path.is_dir())
}

fn relative(root: &Path, path: &Path, is_dir: impl FnOnce() -> bool) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| c.as_os_str().to_string_lossy().into_owned())
        .collect();
    if parts.is_empty() {
        return None;
    }
    let rel = parts.join("/");
    (!ignored_rel(&rel, is_dir)).then_some(rel)
}

fn ext_of(name: &str) -> String {
    Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

/// Width and height from the file header, without decoding pixels.
fn dimensions(path: &Path, ext: &str) -> Option<(u32, u32)> {
    match ext {
        // PSD header: signature(4) version(2) reserved(6) channels(2) height(4) width(4)
        "psd" => {
            let mut h = [0u8; 22];
            std::fs::File::open(path).ok()?.read_exact(&mut h).ok()?;
            (&h[..4] == b"8BPS").then(|| {
                let be = |b: &[u8]| u32::from_be_bytes([b[0], b[1], b[2], b[3]]);
                (be(&h[18..22]), be(&h[14..18]))
            })
        }
        // DDS header: magic(4) size(4) flags(4) height(4) width(4)
        "dds" => {
            let mut h = [0u8; 20];
            std::fs::File::open(path).ok()?.read_exact(&mut h).ok()?;
            (&h[..4] == b"DDS ").then(|| {
                let le = |b: &[u8]| u32::from_le_bytes([b[0], b[1], b[2], b[3]]);
                (le(&h[16..20]), le(&h[12..16]))
            })
        }
        "ase" | "aseprite" => {
            let mut h = [0u8; 12];
            std::fs::File::open(path).ok()?.read_exact(&mut h).ok()?;
            crate::aseprite::size(&h)
        }
        // Caught like in thumbs::decode: a decoder panic here would poison the db lock the watcher holds.
        e if DECODABLE.contains(&e) => std::panic::catch_unwind(|| image::image_dimensions(path).ok())
            .ok()
            .flatten(),
        _ => None,
    }
}

/// Check live metadata even when the watcher has not caught up yet.
pub(crate) fn matches_stamp(path: &Path, size: i64, mtime: i64) -> bool {
    path.metadata().is_ok_and(|m| {
        m.is_file()
            && m.len() as i64 == size
            && m.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|t| t.as_millis() as i64 == mtime)
    })
}

/// The last `seen` stamp handed out, so stamps only go up even when the clock steps back.
static LAST_SEEN: AtomicI64 = AtomicI64::new(0);

/// Now, as a `seen` stamp, above every stamp before it. A scan's sweep keeps rows stamped after it began, such as
/// files the watcher saw change.
fn seen_now() -> i64 {
    let now = std::time::SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(1, |d| d.as_nanos() as i64);
    let last = LAST_SEEN.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |l| Some(now.max(l + 1)));
    now.max(last.unwrap() + 1)
}

// File IDs are local to a volume. They can be reused and shared by hard links, so they are
// evidence for a move, never a primary key. Keep the different Windows ID formats distinct.
#[cfg(windows)]
pub(crate) fn file_identity(path: &Path) -> Option<String> {
    use notify_debouncer_full::file_id::{FileId, get_file_id};
    match get_file_id(path).ok()? {
        FileId::HighRes {
            volume_serial_number,
            file_id,
        } if file_id != 0 => Some(format!("win128:{volume_serial_number:x}:{file_id:x}")),
        FileId::LowRes {
            volume_serial_number,
            file_index,
        } if file_index != 0 => Some(format!("win64:{volume_serial_number:x}:{file_index:x}")),
        _ => None,
    }
}

#[cfg(unix)]
pub(crate) fn file_identity(meta: &Metadata) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    (meta.ino() != 0).then(|| format!("unix:{:x}:{:x}", meta.dev(), meta.ino()))
}

#[derive(PartialEq, Eq)]
struct FileInfo {
    size: i64,
    mtime: i64,
    created_ns: Option<i64>,
    identity: Option<String>,
}

impl FileInfo {
    fn from_metadata(meta: &Metadata) -> Self {
        let mtime = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as i64);
        Self {
            size: meta.len() as i64,
            mtime,
            created_ns: meta
                .created()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .and_then(|d| i64::try_from(d.as_nanos()).ok()),
            #[cfg(unix)]
            identity: file_identity(meta),
            #[cfg(windows)]
            identity: None,
        }
    }

    fn identify(&mut self, _path: &Path) {
        #[cfg(windows)]
        if self.identity.is_none() {
            self.identity = file_identity(_path);
        }
    }
}

type ScanEntry = std::result::Result<(PathBuf, FileInfo), PathBuf>;

/// Directory listings on Windows omit the file ID. Avoid opening every unchanged file
/// on each rescan. Watcher events always re-read the ID, even for identical timestamps.
#[cfg(windows)]
fn reuse_identities(
    conn: &Connection,
    root_id: i64,
    root: &Path,
    batch: &mut [ScanEntry],
    stop: &AtomicBool,
) -> Result<()> {
    let mut find = conn.prepare_cached(
        "SELECT file_identity FROM assets WHERE root_id = ?1 AND rel_path = ?2
         AND size = ?3 AND mtime = ?4 AND created_ns = ?5 AND file_identity IS NOT NULL",
    )?;
    for (path, file) in batch.iter_mut().flatten() {
        if stop.load(Ordering::Acquire) {
            break;
        }
        if let Some(created) = file.created_ns
            && let Some(rel) = relative(root, path, || false)
        {
            file.identity = find
                .query_row(params![root_id, rel, file.size, file.mtime, created], |r| r.get(0))
                .optional()?;
        }
    }
    Ok(())
}

#[cfg(windows)]
fn identify_batch(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    batch: &mut [ScanEntry],
    stop: &AtomicBool,
) -> Result<()> {
    reuse_identities(&db.lock().unwrap(), root_id, root, batch, stop)?;
    // Opening files for IDs is the slow part of a cold scan. Only split large batches,
    // and never hold the database lock while waiting for the filesystem.
    let mut missing: Vec<_> = batch
        .iter_mut()
        .flatten()
        .filter(|(_, file)| file.identity.is_none())
        .collect();
    let workers = std::thread::available_parallelism().map_or(1, |n| n.get().min(4));
    let identify = |chunk: &mut [&mut (PathBuf, FileInfo)]| {
        for (path, file) in chunk {
            if stop.load(Ordering::Acquire) {
                break;
            }
            file.identify(path);
        }
    };
    if missing.len() < 64 || workers == 1 {
        identify(&mut missing);
    } else {
        let chunk_size = missing.len().div_ceil(workers);
        std::thread::scope(|scope| {
            for chunk in missing.chunks_mut(chunk_size) {
                scope.spawn(move || identify(chunk));
            }
        });
    }
    Ok(())
}

/// Same-stamp replacements bypass the size/mtime triggers. Discard derived
/// data, including pending suggestions, but keep accepted tags and other edits.
fn clear_derived(conn: &Connection, id: i64) -> Result<()> {
    for table in ["audio_info", "image_features", "tag_suggestions", "ai_asked"] {
        conn.execute(&format!("DELETE FROM {table} WHERE asset_id = ?1"), [id])?;
    }
    Ok(())
}

/// Filesystem observations and optional move proof collected outside the write lock.
pub(crate) struct Observed {
    rel: String,
    file: FileInfo,
    seen: i64,
    dims: Option<(u32, u32)>,
    proof: Option<recovery::Candidate>,
}

impl Observed {
    fn read(root: &Path, path: &Path, file: FileInfo, seen: i64, watch: bool) -> Option<Self> {
        let rel = relative(root, path, || false)?;
        if !watch && LAST_SEEN.load(Ordering::Relaxed) > seen && !path.is_file() {
            return None;
        }
        let dims = if watch {
            let ext = ext_of(&rel);
            (kind_of(&ext) == "image").then(|| dimensions(path, &ext).unwrap_or((0, 0)))
        } else {
            None
        };
        Some(Self {
            rel,
            file,
            seen,
            dims,
            proof: None,
        })
    }

    fn lookup(&mut self, conn: &Connection, root_id: i64) -> Result<()> {
        self.proof = recovery::candidate(conn, root_id, &self.rel, &self.file, self.seen)?;
        Ok(())
    }

    fn verify(&mut self, root: &Path) {
        if self
            .proof
            .as_ref()
            .is_some_and(|p| !p.verify(root, &self.rel, &self.file))
        {
            self.proof = None;
        }
    }
}

/// Return an unchanged ID for the walk's private set. Inserts, edits and
/// reconnects already carry a fresh stamp, as do newer observations.
fn upsert_file(
    conn: &Connection,
    root_id: i64,
    observed: &Observed,
    touched: &mut Vec<i64>,
    matches: &mut recovery::Matches,
) -> Result<Option<i64>> {
    let Observed {
        rel,
        file,
        seen,
        dims,
        proof,
    } = observed;
    let seen = *seen;
    let FileInfo {
        size,
        mtime,
        identity,
        created_ns,
    } = file;
    type Previous = (i64, i64, i64, i64, Option<String>, Option<i64>);
    let prev = conn
        .prepare_cached(
            "SELECT id, seen, size, mtime, file_identity, created_ns FROM assets WHERE root_id = ?1 AND rel_path = ?2",
        )?
        .query_row(params![root_id, rel], |r| Previous::try_from(r))
        .optional()?;
    if prev.is_none()
        && let Some(proof) = proof
        && let Some(id) = recovery::reconnect(conn, root_id, rel, file, seen, proof, matches)?
    {
        touched.push(id);
        return Ok(None);
    }
    // A watcher event committed since traversal began has more recent evidence.
    if prev.as_ref().is_some_and(|row| row.1 > seen) {
        return Ok(None);
    }
    let inserted = prev.is_none();
    if let Some((id, _, old_size, old_mtime, old, birth)) = prev
        && (old_size, old_mtime) == (*size, *mtime)
    {
        if old == *identity && birth == *created_ns {
            return Ok(Some(id));
        }
        if (old.is_none() || old == *identity || identity.is_none())
            && !matches!((birth, created_ns), (Some(a), Some(b)) if a != *b)
        {
            // Backfill old libraries without re-decoding files or announcing a visible change.
            conn.prepare_cached("UPDATE assets SET seen = ?2, file_identity = ?3, created_ns = ?4 WHERE id = ?1")?
                .execute(params![id, seen, identity, created_ns])?;
            return Ok(None);
        }
        // An atomic replacement can preserve both size and timestamp. Discard derived data
        // whose normal size/mtime check would otherwise continue to accept the old bytes.
        clear_derived(conn, id)?;
    }

    if inserted {
        matches.inserted(file);
    } else {
        *matches = recovery::Matches::default();
    }
    let name = rel.rsplit('/').next().unwrap_or(rel).to_string();
    let ext = ext_of(&name);
    let kind = kind_of(&ext);
    let id = conn.prepare_cached(
        "INSERT INTO assets (id, root_id, rel_path, name, ext, kind, size, mtime, width, height, seen, file_identity, created_ns, first_indexed)
         VALUES ((SELECT max(asset, coalesce((SELECT max(id) FROM assets), 0)) + 1 FROM deleted_ids),
                 ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?10 / 1000000)
         ON CONFLICT (root_id, rel_path) DO UPDATE SET
           name = excluded.name, ext = excluded.ext, kind = excluded.kind, size = excluded.size,
           mtime = excluded.mtime, width = excluded.width, height = excluded.height, seen = excluded.seen,
           hash = NULL, file_identity = excluded.file_identity, created_ns = excluded.created_ns,
           replacement = CASE WHEN assets.mtime = excluded.mtime AND assets.size = excluded.size
                              THEN -1 - (random() & 4503599627370495) END
         RETURNING id")?.query_row(
        params![
            root_id,
            rel,
            name,
            ext,
            kind,
            size,
            mtime,
            dims.map(|d| d.0),
            dims.map(|d| d.1),
            seen,
            identity,
            created_ns
        ],
        |r| r.get(0),
    )?;
    touched.push(id);
    Ok(None)
}

/// Read file IDs while building each batch, before taking the full scan's database lock.
/// A metadata failure yields Err(path). An unavailable file ID alone never hides a file.
fn walk<'a>(
    dir: &'a Path,
    stop: &'a AtomicBool,
    index: Option<&'a crate::watch::Index>,
) -> impl Iterator<Item = ScanEntry> + 'a {
    let mut entries = WalkDir::new(dir).follow_links(false).into_iter();
    // Check before filtering: an entire tree of ignored files or empty folders
    // can otherwise keep the iterator busy without yielding a single file.
    std::iter::from_fn(move || {
        while !stop.load(Ordering::Acquire) {
            let entry = match entries.next()? {
                Ok(entry) => entry,
                Err(error) => return Some(Err(error.path().unwrap_or(dir).to_path_buf())),
            };
            let name = entry.file_name().to_string_lossy();
            if entry.file_type().is_dir() {
                if entry.depth() > 0 {
                    if ignored_dir(&name) {
                        entries.skip_current_dir();
                    } else if let Some(index) = index {
                        index.folder(entry.path());
                    }
                }
            } else if entry.file_type().is_file() && !ignored_name(&name) {
                return Some(match entry.metadata() {
                    Ok(meta) => Ok((entry.into_path(), FileInfo::from_metadata(&meta))),
                    Err(_) => Err(entry.into_path()),
                });
            }
        }
        None
    })
}

/// Whether `rel` is the path `dir` or under it.
fn under(rel: &str, dir: &str) -> bool {
    rel == dir || rel.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))
}

/// Whether `rel` is under one of the `unread` paths of a scan.
pub(crate) fn unreadable(rel: &str, unread: &[String]) -> bool {
    unread.iter().any(|d| under(rel, d))
}

const BATCH: usize = 500;
const FIRST_BATCH: usize = 48;

pub(crate) struct Monitor<'a> {
    pub index: Option<&'a crate::watch::Index>,
    pub phase: &'a mut dyn FnMut(crate::ScanPhase, usize),
}

/// Full rescan of a root: upsert current files, retaining missing records for review. Commit every
/// [`BATCH`] files and releases the lock in between, so the UI can show (and thumbnail) assets while it runs.
/// `report(conn, count, touched)` is called after every batch, including the sweep and the dimensions pass, with the
/// lock still held and the ids of the rows that batch added, changed or removed. Returns the number of files, or None
/// when the root itself can't be read, or reads as empty while it has rows: then every row is kept as it was.
#[cfg(test)]
pub fn scan_root(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    report: impl FnMut(&Connection, usize, &[i64]),
) -> Result<Option<usize>> {
    scan_checked(db, root_id, root, &AtomicBool::new(false), report).map(|(count, _)| count)
}

#[cfg(test)]
pub fn scan_checked(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    stop: &AtomicBool,
    report: impl FnMut(&Connection, usize, &[i64]),
) -> Result<(Option<usize>, bool)> {
    reconcile(db, root_id, root, root, stop, report)
}

#[cfg(test)]
pub(crate) fn reconcile(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    dir: &Path,
    stop: &AtomicBool,
    report: impl FnMut(&Connection, usize, &[i64]),
) -> Result<(Option<usize>, bool)> {
    reconcile_live(
        db,
        root_id,
        root,
        dir,
        stop,
        Monitor {
            index: None,
            phase: &mut |_, _| {},
        },
        report,
    )
}

/// A dirty directory uses the same evidence as a full verification. Never
/// interpret the absence of its siblings as evidence of a deletion.
pub(crate) fn reconcile_live(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    dir: &Path,
    stop: &AtomicBool,
    monitor: Monitor<'_>,
    report: impl FnMut(&Connection, usize, &[i64]),
) -> Result<(Option<usize>, bool)> {
    let entries = walk(dir, stop, monitor.index);
    reconcile_entries(db, root_id, (root, dir), stop, entries, monitor, report)
}

fn reconcile_entries(
    db: &Mutex<Connection>,
    root_id: i64,
    (root, dir): (&Path, &Path),
    stop: &AtomicBool,
    mut entries: impl Iterator<Item = ScanEntry>,
    monitor: Monitor<'_>,
    mut report: impl FnMut(&Connection, usize, &[i64]),
) -> Result<(Option<usize>, bool)> {
    let stopped = || stop.load(Ordering::Acquire);
    if stopped() {
        return Ok((Some(0), false));
    }
    (monitor.phase)(crate::ScanPhase::Indexing, 0);
    if stopped() {
        return Ok((Some(0), false));
    }
    let prefix = if dir == root {
        String::new()
    } else {
        let Some(rel) = relative(root, dir, || true) else {
            return Ok((Some(0), false));
        };
        if let Some(index) = monitor.index {
            index.folder(dir);
        }
        format!("{rel}/")
    };
    let identity = recovery::maintenance::identity(dir);
    let mut visited = visited::Visited::default();
    // Above every stamp already stored, even ones from a clock that was ahead, so the sweep sees all of them.
    let seen = {
        let conn = db.lock().unwrap();
        let max: Option<i64> = conn.query_row("SELECT MAX(seen) FROM assets WHERE root_id = ?1", [root_id], |r| {
            r.get(0)
        })?;
        LAST_SEEN.fetch_max(max.unwrap_or(0), Ordering::Relaxed);
        seen_now()
    };
    let mut count = 0;
    let mut needs_metadata = dir == root;
    // What couldn't be read, relative to the root ("" for the root itself).
    let mut unread = Vec::new();
    // Publish a small first batch promptly, then amortize database overhead for the rest.
    let mut limit = FIRST_BATCH;
    while !stopped() {
        let batch: Vec<_> = entries.by_ref().take(limit).take_while(|_| !stopped()).collect();
        if stopped() || batch.is_empty() {
            break;
        }
        limit = BATCH;
        #[cfg(windows)]
        let batch = {
            let mut batch = batch;
            identify_batch(db, root_id, root, &mut batch, stop)?;
            batch
        };
        let mut observed = Vec::with_capacity(batch.len());
        for entry in batch {
            if stopped() {
                return Ok((Some(count), false));
            }
            match entry {
                Ok((path, file)) => {
                    if let Some(index) = monitor.index {
                        index.file(&path, file.identity.as_deref());
                    }
                    observed.extend(Observed::read(root, &path, file, seen, false));
                }
                Err(path) => unread.push(rel_of(root, &path).unwrap_or_default()),
            }
        }
        {
            let conn = db.lock().unwrap();
            for file in &mut observed {
                if stopped() {
                    return Ok((Some(count), false));
                }
                file.lookup(&conn, root_id)?;
            }
        }
        for file in &mut observed {
            if stopped() {
                return Ok((Some(count), false));
            }
            file.verify(root);
        }
        let mut touched = Vec::new();
        let mut conn = db.lock().unwrap();
        if stopped() {
            return Ok((Some(count), false));
        }
        let tx = conn.transaction()?;
        let mut matches = recovery::Matches::default();
        for file in &observed {
            if stopped() {
                // Roll back this transaction. Progress only counts committed rows.
                return Ok((Some(count), false));
            }
            if let Some(id) = upsert_file(&tx, root_id, file, &mut touched, &mut matches)? {
                visited.insert(id)?;
            }
        }
        tx.commit()?;
        count += observed.len();
        needs_metadata |= !touched.is_empty();
        report(&conn, count, &touched);
        drop(conn);
        // The mutex isn't fair: without a pause this thread re-locks at once and UI commands starve until the end.
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    // A partial traversal is never evidence that the remaining files disappeared.
    if stopped() {
        return Ok((Some(count), false));
    }
    // An unplugged drive or a renamed folder isn't a library whose files were all deleted. The passes below would also
    // store every file not read yet as unreadable, for good.
    if unread.iter().any(|d| d.is_empty()) {
        return Ok((None, false));
    }
    // Nor is an empty folder that had files: a mount point with its drive not mounted reads as empty. Only one with
    // nothing in it at all, though: files now all under ignored folders leave as usual.
    if identity != recovery::maintenance::identity(dir) || !dir.is_dir() {
        return Ok((Some(count), false));
    }
    if dir == root && count == 0 && std::fs::read_dir(root).is_ok_and(|mut d| d.next().is_none()) {
        let had: bool = db.lock().unwrap().query_row(
            "SELECT EXISTS (SELECT 1 FROM assets WHERE root_id = ?1)",
            [root_id],
            |r| r.get(0),
        )?;
        if had {
            return Ok((None, false));
        }
    }
    // An unreadable child rules out sweeping, but its readable siblings still need metadata.
    if unread.is_empty() {
        (monitor.phase)(crate::ScanPhase::Checking, count);
        // Bound both the write transaction and each delta when a large folder disappeared.
        let mut after = 0;
        loop {
            let mut conn = db.lock().unwrap();
            if stopped() {
                return Ok((Some(count), false));
            }
            let tx = conn.transaction()?;
            let stale: Vec<i64> = tx
                .prepare_cached(
                    "SELECT id FROM available_assets WHERE root_id=?1 AND seen<?2 AND id>?3
                 AND (?5='' OR substr(rel_path,1,length(?5))=?5) ORDER BY id LIMIT ?4",
                )?
                .query_map(params![root_id, seen, after, BATCH as i64, prefix], |r| r.get(0))?
                .collect::<Result<_>>()?;
            let Some(last) = stale.last() else { break };
            after = *last;
            let more = stale.len() == BATCH;
            let mut gone = Vec::new();
            for id in stale {
                if stopped() {
                    return Ok((Some(count), false));
                }
                if !visited.contains(id)? {
                    gone.push(id);
                }
            }
            if gone.is_empty() {
                if !more {
                    break;
                }
                continue;
            }
            for id in &gone {
                if stopped() {
                    return Ok((Some(count), false));
                }
                tx.prepare_cached("UPDATE assets SET missing_path=rel_path,rel_path='/missing/'||id WHERE id=?1")?
                    .execute([id])?;
            }
            tx.commit()?;
            report(&conn, count, &gone);
            drop(conn);
            if !more {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
    }
    if stopped() || (!needs_metadata && unread.is_empty()) {
        return Ok((Some(count), !stopped()));
    }
    (monitor.phase)(crate::ScanPhase::Metadata, count);
    fill_dimensions(db, root_id, root, &unread, stop, |conn, ids| report(conn, count, ids))?;
    crate::audio::fill_audio(db, root_id, root, &unread, None, stop, |conn, ids| {
        report(conn, count, ids)
    })?;
    Ok((Some(count), unread.is_empty() && !stopped()))
}

/// Reads image dimensions for rows that don't have them yet, from file headers, in parallel and in batches.
/// Unreadable files get 0x0 so they aren't retried every scan; files under the scan's `unread` paths wait for the next
/// one. `report(conn, ids)` gets each batch's ids, lock held.
pub fn fill_dimensions(
    db: &Mutex<Connection>,
    root_id: i64,
    root: &Path,
    unread: &[String],
    stop: &AtomicBool,
    mut report: impl FnMut(&Connection, &[i64]),
) -> Result<()> {
    let exts = decodable_sql();
    // By id, so rows skipped (left without dimensions) aren't selected again.
    let sql = format!(
        "SELECT id, rel_path, ext FROM available_assets
         WHERE root_id = ?1 AND id > ?2 AND width IS NULL AND ext IN ({exts}) ORDER BY id LIMIT {BATCH}"
    );
    let root_str = root.to_string_lossy();
    let workers = std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(1, 4));
    let mut after = 0;
    loop {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let todo: Vec<(i64, String, String)> = {
            let conn = db.lock().unwrap();
            let mut stmt = conn.prepare(&sql)?;
            stmt.query_map(params![root_id, after], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<_>>()?
        };
        let Some(last) = todo.last() else {
            return Ok(());
        };
        after = last.0;
        let todo: Vec<_> = todo
            .into_iter()
            .filter(|(_, rel, _)| !unreadable(rel, unread))
            .collect();
        if todo.is_empty() {
            continue;
        }
        let root_str = &root_str;
        let dims: Vec<(i64, (u32, u32))> = std::thread::scope(|s| {
            let handles: Vec<_> = todo
                .chunks(todo.len().div_ceil(workers))
                .map(|chunk| {
                    s.spawn(move || {
                        // Reserve CPU for on-screen thumbnails while reading background headers.
                        crate::low_priority();
                        chunk
                            .iter()
                            .take_while(|_| !stop.load(Ordering::Acquire))
                            .map(|(id, rel, ext)| (*id, dimensions(&abs_path(root_str, rel), ext).unwrap_or((0, 0))))
                            .collect::<Vec<_>>()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap()).collect()
        });
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        let mut conn = db.lock().unwrap();
        let tx = conn.transaction()?;
        for (id, (w, h)) in &dims {
            if stop.load(Ordering::Acquire) {
                return Ok(());
            }
            tx.execute(
                "UPDATE assets SET width = ?2, height = ?3 WHERE id = ?1",
                params![id, w, h],
            )?;
        }
        tx.commit()?;
        report(&conn, &dims.iter().map(|(id, _)| *id).collect::<Vec<_>>());
        drop(conn);
        std::thread::sleep(std::time::Duration::from_millis(1)); // let waiting UI commands in, see scan_root
    }
}

/// Reserve an internal path outside the namespace of valid relative paths. A new file can
/// then occupy the original path without acquiring the missing asset's ID or metadata.
fn mark_missing(conn: &Connection, root_id: i64, rel: &str, touched: &mut Vec<i64>) -> Result<()> {
    let mut stmt = conn.prepare(
        "UPDATE assets SET missing_path = rel_path, rel_path = '/missing/' || id
         WHERE root_id = ?1 AND (rel_path = ?2 OR substr(rel_path, 1, length(?2) + 1) = ?2 || '/')
         RETURNING id",
    )?;
    for id in stmt.query_map(params![root_id, rel], |r| r.get(0))? {
        touched.push(id?);
    }
    Ok(())
}

/// Watcher observations are collected before opening a write transaction.
pub(crate) enum Change {
    Rename(String, String),
    Missing(String),
    File(Observed),
}

impl Change {
    pub fn lookup(&mut self, conn: &Connection, id: i64) -> Result<()> {
        if let Self::File(f) = self {
            f.lookup(conn, id)?;
        }
        Ok(())
    }

    pub fn verify(&mut self, root: &Path) {
        if let Self::File(f) = self {
            f.verify(root);
        }
    }

    /// Returns whether saved folder paths changed, independently of asset IDs.
    pub fn apply(&self, conn: &Connection, id: i64, touched: &mut Vec<i64>) -> Result<bool> {
        match self {
            Self::Rename(from, to) => {
                let moved = crate::folder_state::rename(conn, id, from, to)?;
                rename_rows(conn, id, from, to, touched)?;
                return Ok(moved);
            }
            Self::Missing(rel) => mark_missing(conn, id, rel, touched)?,
            Self::File(f) => {
                // A ZIP can be rewritten in place and have its original timestamp
                // restored. Forward this watcher hint even without a catalog edit.
                if let Some(unchanged) = upsert_file(conn, id, f, touched, &mut recovery::Matches::default())?
                    && ext_of(&f.rel) == "zip"
                    && !touched.contains(&unchanged)
                {
                    touched.push(unchanged);
                }
            }
        }
        Ok(false)
    }
}

pub fn observe(
    root: &Path,
    from: Option<&Path>,
    path: &Path,
    emit: &mut impl FnMut(Change) -> Result<()>,
) -> Result<()> {
    let rel = rel_of(root, path);
    if let Some(from) = from {
        if let (Some(old), Some(to)) = (rel_of(root, from), &rel) {
            emit(Change::Rename(old, to.clone()))?;
        } else {
            observe(root, None, from, emit)?;
        }
    }
    let Some(rel) = rel else { return Ok(()) };
    let seen = seen_now();
    let mut record = |path: &Path, mut file: FileInfo| -> Result<()> {
        file.identify(path);
        if let Some(read) = Observed::read(root, path, file, seen, true) {
            emit(Change::File(read))?;
        }
        Ok(())
    };
    if path.is_dir() {
        for (f, file) in walk(path, &AtomicBool::new(false), None).flatten() {
            record(&f, file)?;
        }
    } else if let Some(meta) = std::fs::metadata(path).ok().filter(|m| m.is_file()) {
        record(path, FileInfo::from_metadata(&meta))?;
    } else if root.is_dir() && std::fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        emit(Change::Missing(rel))?;
    }
    Ok(())
}

#[cfg(test)]
pub fn refresh_path(conn: &Connection, id: i64, root: &Path, path: &Path, touched: &mut Vec<i64>) -> Result<()> {
    observe(root, None, path, &mut |mut c| {
        c.lookup(conn, id)?;
        c.verify(root);
        c.apply(conn, id, touched).map(|_| ())
    })
}

#[cfg(test)]
pub fn rename_path(
    conn: &Connection,
    id: i64,
    root: &Path,
    from: &Path,
    to: &Path,
    touched: &mut Vec<i64>,
) -> Result<()> {
    observe(root, Some(from), to, &mut |mut c| {
        c.lookup(conn, id)?;
        c.verify(root);
        c.apply(conn, id, touched).map(|_| ())
    })
}

/// Moves rows in place so a renamed file or folder keeps edits.
fn rename_rows(conn: &Connection, root_id: i64, from_rel: &str, to_rel: &str, touched: &mut Vec<i64>) -> Result<()> {
    // Editors commonly rename a short-lived, unindexed temp file over a saved
    // asset. With no indexed source this is an in-place edit, or a replayed event.
    if !conn.prepare(
        "SELECT 1 FROM available_assets WHERE root_id=?1 AND (rel_path=?2 OR substr(rel_path,1,length(?2)+1)=?2||'/') LIMIT 1",
    )?.exists(params![root_id, from_rel])? {
        return Ok(());
    }
    // An overwrite must not destroy the displaced file's metadata.
    mark_missing(conn, root_id, to_rel, touched)?;
    conn.execute(
        "UPDATE assets SET rel_path = ?3 || substr(rel_path, length(?2) + 1)
         WHERE root_id = ?1 AND (rel_path = ?2 OR substr(rel_path, 1, length(?2) + 1) = ?2 || '/')",
        params![root_id, from_rel, to_rel],
    )?;
    // Names, extensions and kinds of the moved rows.
    let mut stmt = conn.prepare(
        "SELECT id, rel_path FROM assets WHERE root_id = ?1 AND (rel_path = ?2 OR substr(rel_path, 1, length(?2) + 1) = ?2 || '/')",
    )?;
    let moved: Vec<(i64, String)> = stmt
        .query_map(params![root_id, to_rel], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<Result<_>>()?;
    for (id, rel) in moved {
        touched.push(id);
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_string();
        let ext = ext_of(&name);
        conn.execute(
            "UPDATE assets SET name = ?2, ext = ?3, kind = ?4 WHERE id = ?1",
            params![id, name, ext, kind_of(&ext)],
        )?;
    }
    Ok(())
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::db;
    use std::fs;

    fn setup() -> (tempfile::TempDir, Connection, i64) {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_memory();
        conn.execute(
            "INSERT INTO roots (path) VALUES (?1)",
            [dir.path().display().to_string()],
        )
        .unwrap();
        let id = conn.last_insert_rowid();
        (dir, conn, id)
    }

    #[test]
    fn cold_scan_reports_early_and_discards_a_partially_collected_batch_on_stop() {
        use crate::ScanPhase::{Checking, Indexing, Metadata};

        let (dir, mut conn, id) = setup();
        let root = dir.path();
        let old = root.join("old.txt");
        fs::write(&old, "indexed").unwrap();
        scan(&mut conn, id, root);
        fs::remove_file(&old).unwrap();
        let total = FIRST_BATCH + 8;
        for n in 0..total {
            fs::write(root.join(format!("{n}.txt")), "new").unwrap();
        }

        let db = Mutex::new(conn);
        let stop = AtomicBool::new(false);
        let mut seen = 0;
        // A deterministic cancellation partway through the second batch. An
        // iterator that ignores cancellation itself must not get drained.
        let walking = AtomicBool::new(false);
        let entries = walk(root, &walking, None).inspect(|_| {
            seen += 1;
            if seen == FIRST_BATCH + 2 {
                stop.store(true, Ordering::Release);
            }
        });
        let mut phases = Vec::new();
        let monitor = Monitor {
            index: None,
            phase: &mut |stage, n| phases.push((stage, n)),
        };
        let mut counts = Vec::new();
        let result =
            reconcile_entries(&db, id, (root, root), &stop, entries, monitor, |_, n, _| counts.push(n)).unwrap();
        assert_eq!(result, (Some(FIRST_BATCH), false));
        assert_eq!(seen, FIRST_BATCH + 2);
        assert_eq!(counts, [FIRST_BATCH]);
        assert!(matches!(phases.as_slice(), [(Indexing, 0)]));
        let current = rels(&db.lock().unwrap());
        assert_eq!(current.len(), FIRST_BATCH + 1);
        assert!(current.iter().any(|name| name == "old.txt"));

        phases.clear();
        let monitor = Monitor {
            index: None,
            phase: &mut |stage, n| phases.push((stage, n)),
        };
        let result = reconcile_live(&db, id, root, root, &AtomicBool::new(false), monitor, |_, _, _| {}).unwrap();
        assert_eq!(result, (Some(total), true));
        assert!(
            matches!(phases.as_slice(), [(Indexing, 0), (Checking, x), (Metadata, y)] if *x == total && *y == total)
        );
        let current = rels(&db.lock().unwrap());
        assert_eq!(current.len(), total);
        assert!(current.iter().all(|name| name != "old.txt"));
    }

    #[test]
    fn stopping_before_metadata_keeps_files_for_a_later_pass() {
        let (dir, conn, id) = setup();
        let root = dir.path();
        png(&root.join("image.png"), 6, 8);
        crate::audio::tests::wav(&root.join("sample.wav"), 8_000, 1, 16, 8_000);
        let db = Mutex::new(conn);
        let stop = AtomicBool::new(false);
        let monitor = Monitor {
            index: None,
            phase: &mut |phase, _| {
                assert!(db.try_lock().is_ok(), "phase reports must not hold SQLite");
                if matches!(phase, crate::ScanPhase::Metadata) {
                    stop.store(true, Ordering::Release);
                }
            },
        };
        let result = reconcile_live(&db, id, root, root, &stop, monitor, |_, _, _| {}).unwrap();
        assert_eq!(result, (Some(2), false));
        let rows = db::assets(&db.lock().unwrap(), None).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|a| a.width.is_none() && a.duration_ms.is_none()));
        scan_root(&db, id, root, |_, _, _| {}).unwrap();
        let rows = db::assets(&db.lock().unwrap(), None).unwrap();
        assert!(rows.iter().any(|a| a.width == Some(6)));
        assert!(rows.iter().any(|a| a.duration_ms == Some(1000)));
    }

    #[test]
    fn stopping_before_sweep_preserves_unvisited_rows_and_a_rescan_finishes() {
        let (dir, conn, id) = setup();
        fs::write(dir.path().join("keep.txt"), "a").unwrap();
        conn.execute_batch(
            "WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1201)
             INSERT INTO assets(root_id,rel_path,name,kind,ext,size,mtime,seen)
             SELECT 1,'old/'||i,'item','other','txt',0,0,1 FROM n;",
        )
        .unwrap();
        let db = Mutex::new(conn);
        let stop = AtomicBool::new(false);
        let result = scan_checked(&db, id, dir.path(), &stop, |_, _, _| {
            stop.store(true, Ordering::Release)
        })
        .unwrap();
        assert_eq!(result, (Some(1), false));
        assert_eq!(rels(&db.lock().unwrap()).len(), 1202);
        let mut batches = vec![];
        scan_root(&db, id, dir.path(), |_, _, ids| {
            if !ids.is_empty() {
                batches.push(ids.len())
            }
        })
        .unwrap();
        assert_eq!(batches, [500, 500, 201]);
        let conn = db.lock().unwrap();
        assert_eq!(rels(&conn), ["keep.txt"]);
        assert_eq!(conn.execute("DELETE FROM visibility_change", []).unwrap(), 1);
    }

    #[test]
    fn ordinary_imports_and_edits_leave_saved_metadata_alone() {
        let (dir, mut conn, id) = setup();
        let path = dir.path().join("file.txt");
        fs::write(&path, "one").unwrap();
        scan(&mut conn, id, dir.path());
        fs::write(&path, "longer").unwrap();
        scan(&mut conn, id, dir.path());
        assert_eq!(conn.execute("DELETE FROM visibility_change", []).unwrap(), 0);
        fs::remove_file(&path).unwrap();
        refresh_path(&conn, id, dir.path(), &path, &mut vec![]).unwrap();
        assert_eq!(conn.execute("DELETE FROM visibility_change", []).unwrap(), 1);
    }

    fn rels(conn: &Connection) -> Vec<String> {
        let mut v: Vec<String> = db::assets(conn, None)
            .unwrap()
            .into_iter()
            .map(|a| a.rel_path)
            .collect();
        v.sort();
        v
    }

    /// Runs a full scan on a plain connection (the app passes its shared Mutex). Returns the file count.
    pub fn scan(conn: &mut Connection, root: i64, r: &Path) -> usize {
        scan_touched(conn, root, r).0.unwrap()
    }

    /// A full scan, with every id its batches reported.
    fn scan_touched(conn: &mut Connection, root: i64, r: &Path) -> (Option<usize>, Vec<i64>) {
        let db = Mutex::new(std::mem::replace(conn, Connection::open_in_memory().unwrap()));
        let mut touched = Vec::new();
        let n = scan_root(&db, root, r, |_, _, ids| touched.extend_from_slice(ids)).unwrap();
        *conn = db.into_inner().unwrap();
        (n, touched)
    }

    /// The delta the UI would get for `touched`: (sorted upserted rel paths, removed ids).
    fn delta(conn: &Connection, touched: &[i64]) -> (Vec<String>, Vec<i64>) {
        let (rows, removed) = db::delta(conn, touched).unwrap();
        let mut rels: Vec<String> = rows.into_iter().map(|a| a.rel_path).collect();
        rels.sort();
        (rels, removed)
    }

    fn png(path: &Path, w: u32, h: u32) {
        image::RgbaImage::new(w, h).save(path).unwrap();
    }

    fn identity(conn: &Connection, rel: &str) -> Option<String> {
        conn.query_row("SELECT file_identity FROM assets WHERE rel_path = ?1", [rel], |r| {
            r.get(0)
        })
        .unwrap()
    }

    #[test]
    fn unreadable_child_blocks_sweep_but_not_readable_image_and_audio_metadata() {
        let (dir, mut conn, id) = setup();
        let root = dir.path();
        fs::write(root.join("absent.txt"), "saved").unwrap();
        scan(&mut conn, id, root);
        fs::remove_file(root.join("absent.txt")).unwrap();
        png(&root.join("sprite.png"), 16, 32);
        crate::audio::tests::wav(&root.join("note.wav"), 8_000, 1, 16, 8_000);
        let db = Mutex::new(conn);
        let stop = AtomicBool::new(false);
        let entries = walk(root, &stop, None).chain(std::iter::once(Err(root.join("unreadable"))));
        let monitor = Monitor {
            index: None,
            phase: &mut |_, _| {},
        };
        let result = reconcile_entries(&db, id, (root, root), &stop, entries, monitor, |_, _, _| {}).unwrap();
        assert_eq!(result, (Some(2), false));
        let rows = db::assets(&db.lock().unwrap(), None).unwrap();
        assert!(rows.iter().any(|a| a.name == "absent.txt"));
        assert!(
            rows.iter()
                .any(|a| a.name == "sprite.png" && a.width == Some(16) && a.height == Some(32))
        );
        assert!(rows.iter().any(|a| a.name == "note.wav" && a.duration_ms == Some(1000)));
    }

    #[test]
    fn dirty_subtree_matches_full_verification_without_touching_siblings() {
        let (dir, mut conn, id) = setup();
        let root = dir.path();
        let folder = root.join("art");
        fs::create_dir_all(folder.join("nested")).unwrap();
        fs::create_dir(root.join("artwork")).unwrap();
        for name in ["art/nested/a.txt", "art/remove.txt", "artwork/keep.txt"] {
            fs::write(root.join(name), "before").unwrap();
        }
        scan(&mut conn, id, root);
        let db = Mutex::new(conn);
        let stop = AtomicBool::new(false);
        let walk = |path: &Path| {
            let before = db.lock().unwrap().total_changes();
            let (_, complete) = reconcile(&db, id, root, path, &stop, |_, _, _| {}).unwrap();
            assert!(complete);
            db.lock().unwrap().total_changes() - before
        };
        assert_eq!(walk(root), 0);
        fs::write(folder.join("nested/a.txt"), "after").unwrap();
        fs::write(folder.join("nested/b.txt"), "new").unwrap();
        fs::remove_file(folder.join("remove.txt")).unwrap();
        assert!(walk(&folder) > 0);
        assert_eq!(
            rels(&db.lock().unwrap()),
            ["art/nested/a.txt", "art/nested/b.txt", "artwork/keep.txt"]
        );
        assert_eq!(walk(root), 0);
        assert_eq!(walk(&folder), 0);
    }

    #[test]
    fn unchanged_scan_backfills_identity_without_invalidating_the_asset() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        png(&r.join("hero.png"), 16, 32);
        scan(&mut conn, root, r);
        let id = db::assets(&conn, None).unwrap()[0].id;
        let original = identity(&conn, "hero.png").unwrap();
        db::add_tag(&conn, &[id], "keep").unwrap();
        conn.execute(
            "UPDATE assets SET file_identity = NULL, created_ns = NULL, hash = 'known'",
            [],
        )
        .unwrap();
        for _ in 0..2 {
            assert_eq!(scan_touched(&mut conn, root, r), (Some(1), vec![]));
            assert_eq!(identity(&conn, "hero.png").as_ref(), Some(&original));
            let hero = db::asset(&conn, id).unwrap();
            assert_eq!(hero.tags, ["keep"]);
            assert_eq!((hero.width, hero.height), (Some(16), Some(32)));
            assert!(
                conn.prepare("SELECT 1 FROM assets WHERE hash = 'known'")
                    .unwrap()
                    .exists([])
                    .unwrap()
            );
        }
    }

    #[test]
    fn identity_follows_rename_but_does_not_collapse_copies_or_hard_links() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        let from = r.join("hero.txt");
        let to = r.join("player.txt");
        fs::write(&from, "sprite").unwrap();
        fs::copy(&from, r.join("copy.txt")).unwrap();
        fs::hard_link(&from, r.join("link.txt")).unwrap();
        assert_eq!(scan(&mut conn, root, r), 3);
        let original = identity(&conn, "hero.txt").unwrap();
        assert_eq!(identity(&conn, "link.txt").as_ref(), Some(&original));
        assert_ne!(identity(&conn, "copy.txt").unwrap(), original);
        fs::rename(&from, &to).unwrap();
        rename_path(&conn, root, r, &from, &to, &mut vec![]).unwrap();
        assert_eq!(identity(&conn, "player.txt"), Some(original));
        assert_eq!(db::assets(&conn, None).unwrap().len(), 3);
    }

    #[test]
    fn watcher_replacement_wins_over_stale_scan_even_with_the_same_size_and_time() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        let path = r.join("a.txt");
        fs::write(&path, "old").unwrap();
        scan(&mut conn, root, r);
        let id = db::assets(&conn, None).unwrap()[0].id;
        db::add_tag(&conn, &[id], "keep").unwrap();
        conn.execute("UPDATE assets SET hash = 'stale'", []).unwrap();
        conn.execute("INSERT INTO tag_suggestions VALUES (?1, 'obsolete')", [id])
            .unwrap();
        let stamp = seen_now();
        let old_meta = fs::metadata(&path).unwrap();
        let mut old = FileInfo::from_metadata(&old_meta);
        old.identify(&path);
        // Keep the old file allocated to prevent immediate file ID reuse.
        fs::rename(&path, r.join("previous.txt")).unwrap();
        fs::write(&path, "new").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(old_meta.modified().unwrap())
            .unwrap();
        let mut touched = vec![];
        refresh_path(&conn, root, r, &path, &mut touched).unwrap();
        assert_eq!(touched, [id]);
        let replacement = identity(&conn, "a.txt").unwrap();
        assert_ne!(Some(&replacement), old.identity.as_ref());
        assert!(
            conn.prepare("SELECT 1 FROM assets WHERE hash IS NULL")
                .unwrap()
                .exists([])
                .unwrap()
        );
        let asset = db::asset(&conn, id).unwrap();
        assert_eq!(asset.mtime, old.mtime);
        assert_ne!(asset.cache_stamp, old.mtime);
        assert!(asset.suggested.is_empty());
        assert_eq!(asset.tags, ["keep"]);
        touched.clear();
        let observed = Observed {
            rel: "a.txt".into(),
            file: old,
            seen: stamp,
            dims: None,
            proof: None,
        };
        upsert_file(&conn, root, &observed, &mut touched, &mut recovery::Matches::default()).unwrap();
        assert!(touched.is_empty());
        assert_eq!(identity(&conn, "a.txt"), Some(replacement));
    }

    #[test]
    fn offline_folder_rename_survives_reopen_and_preserves_the_entire_record() {
        let tmp = tempfile::tempdir().unwrap();
        let db_path = tmp.path().join("library.db");
        let root = tmp.path().join("Sprites");
        fs::create_dir_all(root.join("old")).unwrap();
        png(&root.join("old/hero.png"), 64, 16);
        let mut conn = db::open(&db_path).unwrap();
        conn.execute("INSERT INTO roots(path) VALUES (?1)", [root.display().to_string()])
            .unwrap();
        scan(&mut conn, 1, &root);
        let id = db::assets(&conn, None).unwrap()[0].id;
        if root.join("old/hero.png").metadata().unwrap().created().is_err() {
            let hash = crate::dupes::hash_file(&root.join("old/hero.png")).unwrap();
            conn.execute("UPDATE assets SET hash=?1 WHERE id=?2", params![hash, id])
                .unwrap();
        }
        db::add_tag(&conn, &[id], "hero").unwrap();
        db::set_favorite(&conn, &[id], true).unwrap();
        db::set_rating(&conn, &[id], 5).unwrap();
        db::set_note(&conn, id, "Walk").unwrap();
        let sheet = db::SpriteSheet {
            cols: 4,
            rows: 1,
            fps: 12,
        };
        db::set_sprite_sheet(&conn, id, sheet).unwrap();
        let group = db::create_collection(&conn, "Characters", None).unwrap();
        db::set_in_collection(&conn, group, &[id], true).unwrap();
        drop(conn);
        fs::rename(root.join("old"), root.join("new")).unwrap();
        let mut conn = db::open(&db_path).unwrap();
        let (_, ids) = scan_touched(&mut conn, 1, &root);
        assert_eq!(ids, [id]);
        assert_eq!(delta(&conn, &ids), (vec!["new/hero.png".into()], vec![]));
        let hero = db::asset(&conn, id).unwrap();
        assert_eq!(hero.tags, ["hero"]);
        assert!(hero.favorite);
        assert_eq!(hero.rating, 5);
        assert_eq!(db::notes(&conn).unwrap()[&id], "Walk");
        assert_eq!(db::sprite_sheet(&conn, id).unwrap(), Some(sheet));
        assert_eq!(db::collections(&conn).unwrap()[0].asset_ids, [id]);
        assert!(recovery::list(&conn).unwrap().is_empty());
    }

    #[test]
    fn ambiguous_duplicates_wait_for_manual_relink_and_never_overwrite_edits() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::write(r.join("a.txt"), "duplicate").unwrap();
        fs::copy(r.join("a.txt"), r.join("b.txt")).unwrap();
        scan(&mut conn, root, r);
        let hash = crate::dupes::hash_file(&r.join("a.txt")).unwrap();
        conn.execute("UPDATE assets SET hash=?1", [hash]).unwrap();
        let id = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.name == "a.txt")
            .unwrap()
            .id;
        db::add_tag(&conn, &[id], "retained").unwrap();
        conn.execute("INSERT INTO tag_suggestions(asset_id,tag) VALUES(?1,'obsolete')", [id])
            .unwrap();
        assert_eq!(db::asset(&conn, id).unwrap().suggested, ["obsolete"]);
        fs::rename(r.join("a.txt"), r.join("c.txt")).unwrap();
        scan(&mut conn, root, r);
        assert!(db::asset(&conn, id).is_err());
        assert!(db::assets(&conn, Some(&[id])).unwrap().is_empty());
        assert_eq!(recovery::list(&conn).unwrap().len(), 1);
        let new = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.name == "c.txt")
            .unwrap();
        assert!(new.tags.is_empty());
        assert!(!recovery::forget(&conn, new.id).unwrap());
        db::set_favorite(&conn, &[new.id], true).unwrap();
        assert!(recovery::relink(&mut conn, id, new.id, &new.path, new.cache_stamp).is_err());
        db::set_favorite(&conn, &[new.id], false).unwrap();
        assert!(recovery::relink(&mut conn, id, new.id, &new.path, new.cache_stamp + 1).is_err());
        recovery::relink(&mut conn, id, new.id, &new.path, new.cache_stamp).unwrap();
        assert_eq!(db::asset(&conn, id).unwrap().tags, ["retained"]);
        assert!(db::asset(&conn, id).unwrap().suggested.is_empty());
        assert!(recovery::list(&conn).unwrap().is_empty());
        fs::remove_file(&new.path).unwrap();
        scan(&mut conn, root, r);
        assert!(recovery::forget(&conn, id).unwrap());
        assert_eq!(fs::read_to_string(r.join("b.txt")).unwrap(), "duplicate");
    }

    #[test]
    fn tag_changes_and_their_undo_reach_missing_files() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::write(r.join("old.txt"), "coin").unwrap();
        scan(&mut conn, root, r);
        let id = db::assets(&conn, None).unwrap()[0].id;
        db::add_tag(&conn, &[id], "coin").unwrap();
        fs::remove_file(r.join("old.txt")).unwrap();
        fs::write(r.join("new.txt"), "another coin").unwrap();
        scan(&mut conn, root, r);
        assert_eq!(recovery::list(&conn).unwrap().len(), 1);
        let tags = |conn: &Connection| -> Option<String> {
            conn.query_row(
                "SELECT group_concat(tag) FROM asset_tags WHERE asset_id = ?1",
                [id],
                |r| r.get(0),
            )
            .unwrap()
        };
        let coin = ["coin".to_string()];

        let (undo, _, touched) = db::delete_tags(&conn, &coin).unwrap();
        assert_eq!(tags(&conn), None);
        // The UI dropped the row when the file went missing: it must not come back as an asset.
        assert_eq!(delta(&conn, &touched), (vec![], vec![id]));
        db::restore_tags(&conn, &undo).unwrap();
        assert_eq!(tags(&conn).as_deref(), Some("coin"));

        let (undo, touched) = db::rename_tags(&conn, &coin, "gold").unwrap();
        assert_eq!(delta(&conn, &touched), (vec![], vec![id]));
        let new = db::assets(&conn, None).unwrap().pop().unwrap();
        recovery::relink(&mut conn, id, new.id, &new.path, new.cache_stamp).unwrap();
        assert_eq!(db::asset(&conn, id).unwrap().tags, ["gold"]);

        // An Undo from before the relink still finds the asset, and never a file that came after it.
        let touched = db::restore_tags(&conn, &undo).unwrap();
        assert_eq!(delta(&conn, &touched), (vec!["new.txt".into()], vec![]));
        assert_eq!(db::asset(&conn, id).unwrap().tags, ["coin"]);
        fs::remove_file(r.join("new.txt")).unwrap();
        fs::write(r.join("later.txt"), "later").unwrap();
        scan(&mut conn, root, r);
        assert!(recovery::forget(&conn, id).unwrap());
        db::restore_tags(&conn, &undo).unwrap();
        assert!(db::assets(&conn, None).unwrap()[0].tags.is_empty());
    }

    #[test]
    fn dds_dimensions_come_from_its_header() {
        let dir = tempfile::tempdir().unwrap();
        let (dds, other) = (dir.path().join("a.dds"), dir.path().join("b.dds"));
        // Magic, header size and flags, then height 2 and width 8. Nothing else is read, whatever the format.
        let header: Vec<u8> = [
            *b"DDS ",
            124u32.to_le_bytes(),
            [0; 4],
            2u32.to_le_bytes(),
            8u32.to_le_bytes(),
        ]
        .concat();
        fs::write(&dds, header).unwrap();
        fs::write(&other, [0; 20]).unwrap();
        assert_eq!(dimensions(&dds, "dds"), Some((8, 2)));
        assert_eq!(dimensions(&other, "dds"), None);
    }

    #[test]
    fn scan_upserts_and_sweeps() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("sprites/.hidden")).unwrap();
        png(&r.join("sprites/hero.png"), 32, 16);
        fs::write(r.join("sprites/hero.png.meta"), "x").unwrap();
        fs::write(r.join("sprites/.hidden/x.png"), "x").unwrap();
        fs::write(r.join("jump.wav"), "RIFF").unwrap();

        assert_eq!(scan(&mut conn, root, r), 2);
        assert_eq!(rels(&conn), ["jump.wav", "sprites/hero.png"]);
        let hero = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.name == "hero.png")
            .unwrap();
        assert_eq!(
            (hero.kind.as_str(), hero.width, hero.height),
            ("image", Some(32), Some(16))
        );
        assert!(
            hero.path
                .ends_with(&format!("sprites{}hero.png", std::path::MAIN_SEPARATOR))
        );

        // Tags survive a rescan; deleted files drop out.
        db::add_tag(&conn, &[hero.id], "player").unwrap();
        fs::remove_file(r.join("jump.wav")).unwrap();
        scan(&mut conn, root, r);
        let all = db::assets(&conn, None).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!((all[0].id, all[0].tags.clone()), (hero.id, vec!["player".to_string()]));
    }

    #[test]
    fn a_missing_root_keeps_its_rows() {
        let (dir, mut conn, root) = setup();
        let lib = dir.path().join("lib");
        fs::create_dir_all(lib.join("art")).unwrap();
        // A new, empty folder is just empty.
        assert_eq!(scan_touched(&mut conn, root, &lib), (Some(0), vec![]));
        png(&lib.join("art/a.png"), 4, 4);
        fs::write(lib.join("b.ogg"), "x").unwrap();
        scan(&mut conn, root, &lib);
        let ids: Vec<i64> = db::assets(&conn, None).unwrap().iter().map(|a| a.id).collect();
        db::add_tag(&conn, &ids, "keep").unwrap();

        // An unplugged drive or a renamed folder isn't a library whose files were all deleted.
        fs::rename(&lib, dir.path().join("away")).unwrap();
        assert_eq!(scan_touched(&mut conn, root, &lib), (None, vec![]));
        let all = db::assets(&conn, None).unwrap();
        assert_eq!(rels(&conn), ["art/a.png", "b.ogg"]);
        assert!(all.iter().all(|a| a.tags == ["keep"]));

        // So isn't an empty folder in its place: a mount point whose drive isn't mounted.
        fs::create_dir(&lib).unwrap();
        assert_eq!(scan_touched(&mut conn, root, &lib), (None, vec![]));
        assert_eq!(rels(&conn), ["art/a.png", "b.ogg"]);
        fs::remove_dir(&lib).unwrap();

        // Back again: a rescan finds the same rows.
        fs::rename(dir.path().join("away"), &lib).unwrap();
        assert_eq!(scan_touched(&mut conn, root, &lib), (Some(2), vec![]));

        // The sweep keeps what's under a subfolder that couldn't be read.
        assert!(under("art/a.png", "art") && under("art", "art"));
        assert!(!under("artwork/a.png", "art") && !under("b.ogg", "art"));

        // Moved for good and relinked: rows are matched by their path in the root, so they keep ids and tags.
        let moved = dir.path().join("moved");
        let a_id = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.rel_path == "art/a.png")
            .unwrap()
            .id;
        fs::rename(&lib, &moved).unwrap();
        fs::remove_file(moved.join("b.ogg")).unwrap();
        conn.execute(
            "UPDATE roots SET path = ?1 WHERE id = ?2",
            rusqlite::params![moved.to_str(), root],
        )
        .unwrap();
        assert_eq!(scan_touched(&mut conn, root, &moved).0, Some(1));
        let all = db::assets(&conn, None).unwrap();
        assert_eq!(
            all.iter().map(|a| (a.id, a.rel_path.as_str())).collect::<Vec<_>>(),
            [(a_id, "art/a.png")]
        );
        assert_eq!(all[0].tags, ["keep"]);
        assert!(all[0].path.starts_with(moved.to_str().unwrap()));
    }

    #[test]
    fn passes_leave_unreadable_files_for_later() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("art")).unwrap();
        png(&r.join("art/a.png"), 4, 4);
        fs::write(r.join("art/b.ogg"), "x").unwrap();
        png(&r.join("c.png"), 2, 2);
        scan(&mut conn, root, r);
        // As if a scan stopped before the passes, and art/ couldn't be read on the next one.
        conn.execute("UPDATE assets SET width = NULL, height = NULL", [])
            .unwrap();
        conn.execute("DELETE FROM audio_info", []).unwrap();
        fs::rename(r.join("art"), r.join("away")).unwrap();

        let db = Mutex::new(conn);
        let unread = ["art".to_string()];
        fill_dimensions(&db, root, r, &unread, &AtomicBool::new(false), |_, _| {}).unwrap();
        crate::audio::fill_audio(&db, root, r, &unread, None, &AtomicBool::new(false), |_, _| {}).unwrap();
        let conn = db.into_inner().unwrap();
        let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
        // Only c.png was read; art/a.png and art/b.ogg wait for a scan that can read them.
        assert_eq!(count("SELECT count(*) FROM assets WHERE width IS NULL"), 2);
        assert_eq!(count("SELECT count(*) FROM audio_info"), 0);
        assert_eq!(count("SELECT width FROM assets WHERE rel_path = 'c.png'"), 2);
    }

    #[test]
    fn rename_keeps_tags() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("old")).unwrap();
        fs::write(r.join("old/a.png"), "x").unwrap();
        fs::write(r.join("b.ogg"), "x").unwrap();
        scan(&mut conn, root, r);
        let ids: Vec<i64> = db::assets(&conn, None).unwrap().iter().map(|a| a.id).collect();
        db::add_tag(&conn, &ids, "keep").unwrap();

        // File rename that changes the kind.
        fs::rename(r.join("b.ogg"), r.join("b.txt")).unwrap();
        rename_path(&conn, root, r, &r.join("b.ogg"), &r.join("b.txt"), &mut vec![]).unwrap();
        // Folder rename.
        fs::rename(r.join("old"), r.join("new")).unwrap();
        rename_path(&conn, root, r, &r.join("old"), &r.join("new"), &mut vec![]).unwrap();

        let all = db::assets(&conn, None).unwrap();
        assert_eq!(rels(&conn), ["b.txt", "new/a.png"]);
        assert!(all.iter().all(|a| a.tags == ["keep"]));
        assert_eq!(all.iter().find(|a| a.name == "b.txt").unwrap().kind, "text");
    }

    #[test]
    fn scan_reports_changes_and_sweep() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::write(r.join("a.png"), "x").unwrap();
        fs::write(r.join("b.wav"), "x").unwrap();
        let (_, touched) = scan_touched(&mut conn, root, r);
        assert_eq!(delta(&conn, &touched), (vec!["a.png".into(), "b.wav".into()], vec![]));

        // A rescan with nothing changed reports nothing, so the UI does no work.
        assert!(scan_touched(&mut conn, root, r).1.is_empty());

        // The sweep reports deleted files; changed files come back as rows.
        let gone = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|a| a.name == "b.wav")
            .unwrap()
            .id;
        fs::remove_file(r.join("b.wav")).unwrap();
        fs::write(r.join("a.png"), "longer").unwrap();
        let (_, touched) = scan_touched(&mut conn, root, r);
        assert_eq!(delta(&conn, &touched), (vec!["a.png".into()], vec![gone]));
    }

    #[test]
    fn files_the_watcher_sees_during_a_scan_survive_its_sweep() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::write(r.join("a.png"), "x").unwrap();
        fs::write(r.join("b.png"), "x").unwrap();
        scan(&mut conn, root, r);
        let a = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|x| x.name == "a.png")
            .unwrap()
            .id;
        db::add_tag(&conn, &[a], "keep").unwrap();

        fs::remove_file(r.join("b.png")).unwrap();
        // b.png was last seen while the clock was an hour ahead: it's still swept.
        conn.execute("UPDATE assets SET seen = seen + 3600000000000 WHERE name = 'b.png'", [])
            .unwrap();
        let shared = Mutex::new(conn);
        let mut first = true;
        scan_root(&shared, root, r, |conn, _, _| {
            // After the files were walked, before the sweep: a.png is saved and renamed, and the watcher catches up.
            if std::mem::take(&mut first) {
                fs::write(r.join("a.png"), "edited").unwrap();
                refresh_path(conn, root, r, &r.join("a.png"), &mut vec![]).unwrap();
                fs::rename(r.join("a.png"), r.join("c.png")).unwrap();
                rename_path(conn, root, r, &r.join("a.png"), &r.join("c.png"), &mut vec![]).unwrap();
            }
        })
        .unwrap();
        let conn = shared.into_inner().unwrap();
        let all = db::assets(&conn, None).unwrap();
        assert_eq!(rels(&conn), ["c.png"]);
        assert_eq!((all[0].id, all[0].tags.clone()), (a, vec!["keep".to_string()]));
    }

    #[test]
    fn saving_via_a_temporary_file_preserves_metadata_and_stale_scans_cannot_resurrect_removals() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        let path = r.join("story.txt");
        let temp = r.join("temp.txt");
        fs::write(&path, "first").unwrap();
        scan(&mut conn, root, r);
        let id = db::assets(&conn, None).unwrap()[0].id;
        db::add_tag(&conn, &[id], "draft").unwrap();
        fs::write(&temp, "revision").unwrap();
        fs::rename(&temp, &path).unwrap();
        rename_path(&conn, root, r, &temp, &path, &mut vec![]).unwrap();
        let a = db::asset(&conn, id).unwrap();
        assert_eq!(a.size, 8);
        assert_eq!(a.tags, ["draft"]);
        assert!(recovery::list(&conn).unwrap().is_empty());
        let seen = seen_now();
        let mut stale = FileInfo::from_metadata(&path.metadata().unwrap());
        stale.identify(&path);
        fs::remove_file(&path).unwrap();
        refresh_path(&conn, root, r, &path, &mut vec![]).unwrap();
        assert!(Observed::read(r, &path, stale, seen, false).is_none());
        assert!(db::assets(&conn, None).unwrap().is_empty());
        assert_eq!(recovery::list(&conn).unwrap().len(), 1);
    }

    #[test]
    fn watcher_reports_add_rename_and_remove() {
        use notify_debouncer_full::notify::event::{
            AccessKind, CreateKind, EventKind, ModifyKind, RemoveKind, RenameMode,
        };
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("old")).unwrap();
        fs::write(r.join("old/a.png"), "x").unwrap();
        scan(&mut conn, root, r);
        let a = db::assets(&conn, None).unwrap()[0].id;
        db::add_tag(&conn, &[a], "keep").unwrap();

        // Add.
        fs::write(r.join("new.png"), "x").unwrap();
        let t = crate::watch::apply(
            &conn,
            root,
            r,
            &EventKind::Create(CreateKind::File),
            &[r.join("new.png")],
        )
        .unwrap();
        assert_eq!(delta(&conn, &t), (vec!["new.png".into()], vec![]));
        let added = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .find(|x| x.name == "new.png")
            .unwrap()
            .id;

        // Folder rename: same id, new path, tags kept.
        fs::rename(r.join("old"), r.join("moved")).unwrap();
        let t = crate::watch::apply(
            &conn,
            root,
            r,
            &EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            &[r.join("old"), r.join("moved")],
        )
        .unwrap();
        let (rows, removed) = db::delta(&conn, &t).unwrap();
        assert!(removed.is_empty());
        assert_eq!(
            rows.iter()
                .map(|x| (x.id, x.rel_path.as_str(), x.tags.clone()))
                .collect::<Vec<_>>(),
            [(a, "moved/a.png", vec!["keep".to_string()])]
        );

        // Remove.
        fs::remove_file(r.join("new.png")).unwrap();
        let t = crate::watch::apply(
            &conn,
            root,
            r,
            &EventKind::Remove(RemoveKind::File),
            &[r.join("new.png")],
        )
        .unwrap();
        assert_eq!(delta(&conn, &t), (vec![], vec![added]));

        // Access events touch nothing.
        let t = crate::watch::apply(
            &conn,
            root,
            r,
            &EventKind::Access(AccessKind::Any),
            &[r.join("moved/a.png")],
        )
        .unwrap();
        assert!(t.is_empty());
    }

    #[test]
    fn stale_undo_cannot_edit_a_replacement_in_the_same_watcher_batch() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        let path = r.join("old.txt");
        fs::write(&path, "old").unwrap();
        scan(&mut conn, root, r);
        let old = db::assets(&conn, None).unwrap()[0].id;
        let collection = db::create_collection(&conn, "Loot", None).unwrap();

        let mut touched = Vec::new();
        let tx = conn.transaction().unwrap();
        fs::remove_file(&path).unwrap();
        refresh_path(&tx, root, r, &path, &mut touched).unwrap();
        fs::write(&path, "new").unwrap();
        refresh_path(&tx, root, r, &path, &mut touched).unwrap();
        tx.commit().unwrap();

        // A delayed Undo can arrive before the UI even receives this batch.
        db::set_favorite(&conn, &[old], true).unwrap();
        db::set_in_collection(&conn, collection, &[old], true).unwrap();
        assert!(!db::assets(&conn, None).unwrap()[0].favorite);
        assert!(db::collections(&conn).unwrap()[0].asset_ids.is_empty());
        assert_eq!(delta(&conn, &touched), (vec!["old.txt".into()], vec![old]));
    }

    #[test]
    fn sprite_sheet_survives_rename_and_rescan() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        png(&r.join("walk.png"), 256, 64);
        scan(&mut conn, root, r);
        let id = db::assets(&conn, None).unwrap()[0].id;
        assert_eq!(db::sprite_sheet(&conn, id).unwrap(), None);

        let sheet = db::SpriteSheet {
            cols: 4,
            rows: 1,
            fps: 12,
        };
        db::set_sprite_sheet(&conn, id, sheet).unwrap();
        let faster = db::SpriteSheet { fps: 24, ..sheet };
        db::set_sprite_sheet(&conn, id, faster).unwrap();
        assert!(db::set_sprite_sheet(&conn, id, db::SpriteSheet { cols: 0, ..sheet }).is_err());

        fs::rename(r.join("walk.png"), r.join("run.png")).unwrap();
        rename_path(&conn, root, r, &r.join("walk.png"), &r.join("run.png"), &mut vec![]).unwrap();
        scan(&mut conn, root, r);
        let all = db::assets(&conn, None).unwrap();
        assert_eq!((all.len(), all[0].id, all[0].name.as_str()), (1, id, "run.png"));
        assert_eq!(db::sprite_sheet(&conn, id).unwrap(), Some(faster));

        // A watcher removal hides the row but retains its slicing for recovery.
        fs::remove_file(r.join("run.png")).unwrap();
        refresh_path(&conn, root, r, &r.join("run.png"), &mut vec![]).unwrap();
        let left: i64 = conn
            .query_row("SELECT count(*) FROM sprite_sheets", [], |r| r.get(0))
            .unwrap();
        assert_eq!(left, 1);
        assert!(db::assets(&conn, None).unwrap().is_empty());
    }

    #[test]
    fn user_ignored_folders_leave_on_rescan() {
        let (dir, mut conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("Exports-zz/old")).unwrap();
        fs::create_dir_all(r.join("art-zz")).unwrap();
        fs::create_dir_all(r.join("b")).unwrap();
        fs::write(r.join("Exports-zz/old/a.png"), "x").unwrap();
        fs::write(r.join("art-zz/c.png"), "x").unwrap();
        // A file named like an ignored folder.
        fs::write(r.join("b/exports-zz"), "x").unwrap();
        fs::write(r.join("b.png"), "x").unwrap();
        assert_eq!(scan(&mut conn, root, r), 4);
        // A second folder whose files are all under a folder about to be ignored.
        let only = tempfile::tempdir().unwrap();
        fs::create_dir_all(only.path().join("exports-zz")).unwrap();
        fs::write(only.path().join("exports-zz/d.png"), "x").unwrap();
        conn.execute(
            "INSERT INTO roots (path) VALUES (?1)",
            [only.path().display().to_string()],
        )
        .unwrap();
        let only_root = conn.last_insert_rowid();
        assert_eq!(scan(&mut conn, only_root, only.path()), 1);

        assert!(db::set_ignored_folders(&conn, &["art/old".into()]).is_err());
        let names = db::set_ignored_folders(
            &conn,
            &[
                " exports-ZZ ".into(),
                "EXPORTS-zz".into(),
                "Backup-zz".into(),
                "".into(),
            ],
        )
        .unwrap();
        assert_eq!(names, ["Backup-zz", "exports-ZZ"]);
        // The list is process-wide and tests run in parallel: only this test sets it, with names no other test uses.
        crate::kind::set_extra_ignored(&names);
        // A folder renamed to an ignored name leaves at once; folders already indexed leave on the next scan.
        fs::rename(r.join("art-zz"), r.join("backup-zz")).unwrap();
        rename_path(&conn, root, r, &r.join("art-zz"), &r.join("backup-zz"), &mut vec![]).unwrap();
        let renamed = rels(&conn);
        scan(&mut conn, root, r);
        // Its files leave too: it isn't empty, like an unmounted drive's mount point would be.
        let only_left = scan_touched(&mut conn, only_root, only.path()).0;
        let skipped = rels(&conn);
        crate::kind::set_extra_ignored(&[]);
        assert_eq!(only_left, Some(0));
        assert_eq!(
            renamed,
            ["Exports-zz/old/a.png", "b.png", "b/exports-zz", "exports-zz/d.png"]
        );
        assert_eq!(skipped, ["b.png", "b/exports-zz"]);

        scan(&mut conn, root, r);
        assert_eq!(
            rels(&conn),
            ["Exports-zz/old/a.png", "b.png", "b/exports-zz", "backup-zz/c.png"]
        );
    }

    #[test]
    fn refresh_adds_and_removes() {
        let (dir, conn, root) = setup();
        let r = dir.path();
        fs::create_dir_all(r.join("pack/sub")).unwrap();
        fs::write(r.join("pack/sub/a.glb"), "x").unwrap();
        refresh_path(&conn, root, r, &r.join("pack"), &mut vec![]).unwrap();
        assert_eq!(rels(&conn), ["pack/sub/a.glb"]);
        fs::remove_dir_all(r.join("pack")).unwrap();
        refresh_path(&conn, root, r, &r.join("pack"), &mut vec![]).unwrap();
        assert!(rels(&conn).is_empty());
        // Ignored paths are never added.
        fs::write(r.join("x.png.meta"), "x").unwrap();
        refresh_path(&conn, root, r, &r.join("x.png.meta"), &mut vec![]).unwrap();
        assert!(rels(&conn).is_empty());

        // Audio details aren't read under the lock: the watcher fills in just the files it saw, after it.
        crate::audio::tests::wav(&r.join("a.wav"), 8_000, 1, 16, 8_000);
        crate::audio::tests::wav(&r.join("b.wav"), 8_000, 1, 16, 8_000);
        refresh_path(&conn, root, r, &r.join("b.wav"), &mut vec![]).unwrap();
        let mut touched = vec![];
        refresh_path(&conn, root, r, &r.join("a.wav"), &mut touched).unwrap();
        let shared = Mutex::new(conn);
        crate::audio::fill_audio(
            &shared,
            root,
            r,
            &[],
            Some(&touched),
            &AtomicBool::new(false),
            |_, _| {},
        )
        .unwrap();
        let conn = shared.into_inner().unwrap();
        let mut got: Vec<_> = db::assets(&conn, None)
            .unwrap()
            .into_iter()
            .map(|a| (a.name, a.duration_ms))
            .collect();
        got.sort();
        assert_eq!(got, [("a.wav".to_string(), Some(1000)), ("b.wav".to_string(), None)]);
    }
}

#[cfg(test)]
mod bench {
    use std::path::Path;
    use std::time::{Duration, Instant};

    /// Fresh database per process. File preparation and validation are outside the timed walks.
    #[test]
    #[ignore]
    fn reconciliation_bench() {
        use std::fs;
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().join("library");
        for group in 0..20 {
            let dir = root.join(format!("pack{group}"));
            fs::create_dir_all(&dir).unwrap();
            for i in 0..500 {
                fs::write(dir.join(format!("{i}.txt")), b"original").unwrap();
            }
        }
        let conn = crate::db::open(&fixture.path().join("scan.db")).unwrap();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [root.display().to_string()])
            .unwrap();
        let db = std::sync::Mutex::new(conn);
        let run = |label, expected| {
            let before = db.lock().unwrap().total_changes();
            let mut changed = 0;
            let start = Instant::now();
            let count = super::scan_root(&db, 1, &root, |_, _, ids| changed += ids.len()).unwrap();
            let ms = start.elapsed().as_secs_f64() * 1000.;
            let writes = db.lock().unwrap().total_changes() - before;
            assert_eq!(count, Some(10_000));
            assert_eq!(changed, expected);
            println!("{label} {ms:.2} ms {writes} writes {changed} changes");
        };
        run("initial", 10_000);
        run("unchanged", 0);
        for i in 0..100 {
            fs::write(root.join(format!("pack0/{i}.txt")), b"edited").unwrap();
        }
        for i in 0..10 {
            fs::remove_file(root.join(format!("pack1/{i}.txt"))).unwrap();
            fs::write(root.join(format!("pack2/new{i}.txt")), b"new").unwrap();
        }
        run("mixed", 120);
        run("settled", 0);
    }

    /// Scan a fresh database, then immediately rescan without changing the files.
    fn sample(dir: &Path) -> (usize, Duration, Duration, Duration) {
        let tmp = tempfile::tempdir().unwrap();
        let conn = crate::db::open(&tmp.path().join("b.db")).unwrap();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [dir.display().to_string()])
            .unwrap();
        let db = std::sync::Mutex::new(conn);
        let t = Instant::now();
        let mut first = None;
        let n = super::scan_root(&db, 1, dir, |_, _, touched| {
            if !touched.is_empty() {
                first.get_or_insert(t.elapsed());
            }
        })
        .unwrap()
        .expect("BENCH_DIR can't be read");
        let cold = t.elapsed();
        let t = Instant::now();
        let rescan = super::scan_root(&db, 1, dir, |_, _, _| {}).unwrap();
        assert_eq!(rescan, Some(n));
        (n, first.expect("no assets indexed"), cold, t.elapsed())
    }

    /// `BENCH_DIR=<folder> cargo test --release scan_bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn scan_bench() {
        let dir = std::path::PathBuf::from(std::env::var("BENCH_DIR").unwrap());
        let (n, first, cold, rescan) = sample(&dir);
        println!("cold scan: {n} files in {cold:?}, first committed assets after {first:?}");
        println!("rescan: {rescan:?}");
    }

    /// Reuse the same files, keeping fixture creation and database setup outside the timings.
    #[test]
    #[ignore]
    fn scan_fixture_bench() {
        let fixture = tempfile::tempdir().unwrap();
        let dir = fixture.path();
        let mut png = std::io::Cursor::new(Vec::new());
        image::RgbaImage::new(16, 16)
            .write_to(&mut png, image::ImageFormat::Png)
            .unwrap();
        for pack in 0..20 {
            let folder = dir.join(format!("pack{pack}"));
            std::fs::create_dir(&folder).unwrap();
            for frame in 0..500 {
                std::fs::write(folder.join(format!("frame{frame}.png")), png.get_ref()).unwrap();
            }
        }

        let samples: [[Duration; 3]; 20] = std::array::from_fn(|_| {
            let (n, first, cold, rescan) = sample(dir);
            assert_eq!(n, 10_000);
            [first, cold, rescan]
        });
        for (i, label) in ["first commit", "cold scan", "rescan"].into_iter().enumerate() {
            let mut times = samples.map(|row| row[i]);
            times.sort_unstable();
            let median = (times[9] + times[10]) / 2;
            println!("10k {label}: median {median:?}, p95 {:?}", times[18]);
        }
    }
}
