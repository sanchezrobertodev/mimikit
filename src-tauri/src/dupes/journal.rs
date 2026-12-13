//! Commit the intent before calling the OS. The asset deletion and the
//! cascading removal of this intent commit together. Never replay a trash call.
use super::{db, hash_file, merge_and_forget};
use rusqlite::{Connection, Result, params};
use std::{fs, path::Path};

pub const SCHEMA: &str = "
CREATE TABLE pending_duplicates(
    keep_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    remove_id INTEGER PRIMARY KEY REFERENCES assets(id) ON DELETE CASCADE,
    keep_path TEXT NOT NULL,
    remove_path TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    CHECK (keep_id != remove_id)
);";

pub(super) fn begin(conn: &Connection, keep: &db::Asset, remove: &db::Asset, digest: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO pending_duplicates VALUES (?1,?2,?3,?4,?5)",
        params![keep.id, remove.id, keep.path, remove.path, digest],
    )?;
    Ok(())
}

pub(super) fn clear(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM pending_duplicates WHERE remove_id=?1", [id])?;
    Ok(())
}

/// Called before watchers or scans. A restored snapshot is historical, so
/// never infer a file operation from its paths. Ambiguous cases retain
/// both rows for normal missing-file review.
pub fn recover(conn: &mut Connection, restored: bool) -> Result<()> {
    if restored {
        conn.execute("DELETE FROM pending_duplicates", [])?;
        return Ok(());
    }
    let pending = conn
        .prepare("SELECT keep_id, remove_id, keep_path, remove_path, fingerprint FROM pending_duplicates")?
        .query_map([], |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, String>(4)?,
            ))
        })?
        .collect::<Result<Vec<_>>>()?;
    for (keep, remove, kept, removed, digest) in pending {
        let path = Path::new(&removed);
        let tx = conn.transaction()?;
        if path.parent().is_some_and(Path::is_dir)
            && fs::symlink_metadata(path).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            && db::asset(&tx, keep).is_ok_and(|a| a.path == kept)
            && db::asset(&tx, remove).is_ok_and(|a| a.path == removed)
            && hash_file(Path::new(&kept)).is_ok_and(|h| h == digest)
        {
            merge_and_forget(&tx, keep, remove)?;
        }
        clear(&tx, remove)?;
        tx.commit()?;
    }
    Ok(())
}
