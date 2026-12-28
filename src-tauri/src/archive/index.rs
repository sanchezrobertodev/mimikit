//! Disposable search data. Only the library owns asset IDs. A query joins its
//! current visible rows, so a move, removal or restore can't resurrect a path.
use super::{Archive, Kind};
use crate::{err, kind};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::Serialize;
use std::fs::File;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const SCHEMA: &str = "
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS containers(
    id INTEGER PRIMARY KEY, root INTEGER NOT NULL, folder TEXT NOT NULL,
    rel TEXT NOT NULL, stamp INTEGER NOT NULL, size INTEGER NOT NULL,
    identity TEXT, revision TEXT NOT NULL, skipped INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members(
    asset INTEGER NOT NULL REFERENCES containers(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, path TEXT NOT NULL, folded TEXT NOT NULL, kind TEXT NOT NULL,
    PRIMARY KEY(asset, ordinal)
) WITHOUT ROWID;";

pub(super) fn writer(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.execute_batch(SCHEMA)?;
    Ok(conn)
}

pub(super) fn reader(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

// Both the file identity and the OS change time must be available before we
// reuse an index. mtime alone misses in-place writes and restored timestamps.
#[cfg(unix)]
fn identity(file: &File) -> Option<String> {
    use std::os::unix::fs::MetadataExt;
    let m = file.metadata().ok()?;
    (m.ino() != 0 && m.ctime() != 0).then(|| format!("{}:{}:{}:{}", m.dev(), m.ino(), m.ctime(), m.ctime_nsec()))
}

#[cfg(windows)]
fn identity(file: &File) -> Option<String> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FileBasicInfo, GetFileInformationByHandle,
        GetFileInformationByHandleEx,
    };
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: file owns this handle for both calls. The writable structures
    // match the requested information classes and live until the calls return.
    let ok = unsafe {
        GetFileInformationByHandle(file.as_raw_handle(), &mut info) != 0
            && GetFileInformationByHandleEx(
                file.as_raw_handle(),
                FileBasicInfo,
                (&raw mut basic).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) != 0
    };
    (ok && basic.ChangeTime != 0 && (info.nFileIndexHigh != 0 || info.nFileIndexLow != 0)).then(|| {
        format!(
            "{}:{}:{}:{}",
            info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow, basic.ChangeTime
        )
    })
}

pub(super) struct Source {
    id: i64,
    root: i64,
    folder: String,
    rel: String,
    stamp: i64,
    size: i64,
}

// A separate read-only connection avoids holding the UI's DB mutex during
// catalog scans. A watcher batch only needs the IDs it changed.
pub(super) fn sources(library: &Connection, root: i64, changed: Option<&[i64]>) -> rusqlite::Result<Vec<Source>> {
    let sql = "SELECT a.id,r.path,a.rel_path,a.cache_stamp,a.size FROM available_assets a
        JOIN roots r ON r.id=a.root_id WHERE a.root_id=?1 AND a.ext='zip'";
    let (sql, args) = match changed {
        Some(ids) => (
            format!("{sql} AND a.id IN (SELECT value FROM json_each(?2))"),
            Some(serde_json::to_string(ids).unwrap()),
        ),
        None => (sql.to_owned(), None),
    };
    let mut stmt = library.prepare(&sql)?;
    let map = |row: &rusqlite::Row<'_>| {
        Ok(Source {
            id: row.get(0)?,
            root,
            folder: row.get(1)?,
            rel: row.get(2)?,
            stamp: row.get(3)?,
            size: row.get(4)?,
        })
    };
    let rows = if let Some(ids) = args {
        stmt.query_map(params![root, ids], map)?
    } else {
        stmt.query_map([root], map)?
    };
    rows.collect()
}

pub(super) fn prune(conn: &Connection, root: i64, sources: &[Source], changed: Option<&[i64]>) -> rusqlite::Result<()> {
    let ids: Vec<_> = sources.iter().map(|s| s.id).collect();
    conn.execute(
        "DELETE FROM containers WHERE root=?1 AND id NOT IN (SELECT value FROM json_each(?2))
        AND (?3 IS NULL OR id IN (SELECT value FROM json_each(?3)))",
        params![
            root,
            serde_json::to_string(&ids).unwrap(),
            changed.map(|v| serde_json::to_string(v).unwrap())
        ],
    )?;
    Ok(())
}

impl Source {
    fn open(&self) -> std::io::Result<File> {
        Archive::source(Path::new(&self.folder), &self.rel)
    }

    /// A failed or unreadable replacement must never leave its predecessor
    /// searchable. Cancellation rolls back the incomplete revision.
    pub(super) fn update(&self, conn: &mut Connection, force: bool, stop: &AtomicBool) -> Result<bool, String> {
        if kind::ignored_rel(&self.rel, || false) {
            conn.execute("DELETE FROM containers WHERE id=?1", [self.id])
                .map_err(err)?;
            return Ok(false);
        }
        let source = self.open();
        let key = source.as_ref().ok().and_then(identity);
        if !force
            && key.is_some()
            && conn
                .query_row(
                    "SELECT 1 FROM containers WHERE id=?1 AND root=?2 AND folder=?3 AND rel=?4
                AND stamp=?5 AND size=?6 AND identity=?7",
                    params![self.id, self.root, self.folder, self.rel, self.stamp, self.size, key],
                    |_| Ok(()),
                )
                .optional()
                .map_err(err)?
                .is_some()
        {
            return Ok(false);
        }
        let zip = source.and_then(|file| Archive::list(file, stop));
        if stop.load(Ordering::Relaxed) {
            return Ok(false);
        }
        let Ok(zip) = zip else {
            conn.execute("DELETE FROM containers WHERE id=?1", [self.id])
                .map_err(err)?;
            return Ok(true);
        };
        let tx = conn.transaction().map_err(err)?;
        tx.execute("DELETE FROM containers WHERE id=?1", [self.id])
            .map_err(err)?;
        tx.execute(
            "INSERT INTO containers VALUES(?1,?2,?3,?4,?5,?6,?7,'',0)",
            params![self.id, self.root, self.folder, self.rel, self.stamp, self.size, key],
        )
        .map_err(err)?;
        let mut digest = blake3::Hasher::new();
        digest.update(key.as_deref().unwrap_or_default().as_bytes());
        let mut skipped = 0;
        {
            let mut insert = tx.prepare("INSERT INTO members VALUES(?1,?2,?3,?4,?5)").map_err(err)?;
            for (ordinal, member) in zip.members().iter().enumerate() {
                if stop.load(Ordering::Relaxed) {
                    return Ok(false);
                }
                let path = member.name.as_ref();
                digest.update(&(path.len() as u64).to_le_bytes());
                digest.update(path.as_bytes());
                digest.update(&member.crc.to_le_bytes());
                digest.update(&member.size.to_le_bytes());
                if member.kind != Kind::File {
                    if member.kind != Kind::Directory {
                        skipped += 1;
                    }
                    continue;
                }
                let ext = path.rsplit_once('.').map_or("", |(_, e)| e);
                insert
                    .execute(params![
                        self.id,
                        ordinal as i64,
                        path,
                        path.to_lowercase(),
                        kind::kind_of(&ext.to_ascii_lowercase())
                    ])
                    .map_err(err)?;
            }
        }
        if stop.load(Ordering::Relaxed) {
            return Ok(false);
        }
        // Reopen by name to notice a swap during the transaction.
        if !self.open().is_ok_and(|f| identity(&f) == key) {
            tx.execute("DELETE FROM containers WHERE id=?1", [self.id])
                .map_err(err)?;
            tx.commit().map_err(err)?;
            return Ok(true);
        }
        tx.execute(
            "UPDATE containers SET revision=?1,skipped=?2 WHERE id=?3",
            params![digest.finalize().to_hex().as_str(), skipped, self.id],
        )
        .map_err(err)?;
        tx.commit().map_err(err)?;
        Ok(false)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hit {
    asset_id: i64,
    root_id: i64,
    revision: String,
    ordinal: i64,
    container: String,
    path: String,
    kind: String,
}

#[derive(Default, Serialize)]
pub(crate) struct Page {
    hits: Vec<Hit>,
    more: bool,
    skipped: i64,
}

const PAGE: usize = 40;

#[cfg(test)]
mod tests;

pub(super) fn search(
    cache: &Path,
    library: &Path,
    query: &str,
    filter: &str,
    after: Option<(i64, i64)>,
    offline: &[i64],
) -> rusqlite::Result<Page> {
    if !cache.exists() {
        return Ok(Page::default());
    }
    let conn = reader(cache)?;
    conn.execute("ATTACH DATABASE ?1 AS library", [library.to_string_lossy().as_ref()])?;
    let mut page = Page::default();
    let (asset, ordinal) = after.unwrap_or((-1, -1));
    // Filter against the current catalog even while a worker is catching up.
    conn.execute_batch(
        "CREATE TEMP VIEW live AS SELECT c.* FROM containers c
        JOIN library.available_assets a ON a.id=c.id AND a.root_id=c.root AND a.ext='zip'
            AND a.rel_path=c.rel AND a.cache_stamp=c.stamp AND a.size=c.size
        JOIN library.roots r ON r.id=c.root AND r.path=c.folder",
    )?;
    let offline = serde_json::to_string(offline).unwrap();
    page.skipped = conn.query_row(
        "SELECT coalesce(sum(skipped),0) FROM live
        WHERE root NOT IN (SELECT value FROM json_each(?1))",
        [&offline],
        |r| r.get(0),
    )?;
    let mut stmt = conn.prepare(
        "SELECT c.id,c.revision,m.ordinal,c.rel,m.path,m.kind,c.root FROM live c
        CROSS JOIN members m ON m.asset=c.id WHERE c.id>=?1 AND (m.asset,m.ordinal)>(?1,?2)
        AND c.root NOT IN (SELECT value FROM json_each(?3))
        AND (?4='' OR m.kind=?4) AND instr(m.folded,?5)>0
        ORDER BY c.id,m.ordinal",
    )?;
    let mut rows = stmt.query(params![asset, ordinal, offline, filter, query.trim().to_lowercase()])?;
    while let Some(row) = rows.next()? {
        let container: String = row.get(3)?;
        let path: String = row.get(4)?;
        if kind::ignored_rel(&container, || false) || kind::ignored_rel(&path, || false) {
            continue;
        }
        if page.hits.len() == PAGE {
            page.more = true;
            break;
        }
        page.hits.push(Hit {
            asset_id: row.get(0)?,
            root_id: row.get(6)?,
            revision: row.get(1)?,
            ordinal: row.get(2)?,
            container,
            path,
            kind: row.get(5)?,
        });
    }
    Ok(page)
}
