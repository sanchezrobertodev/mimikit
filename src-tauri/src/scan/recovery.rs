//! Reconnect a moved file before issuing a new ID. Only match within the same root.
//! A missing path alone, a matching filename or matching timestamps are insufficient.
use super::{FileInfo, ext_of, kind_of};
use crate::{db, err};
use rusqlite::{Connection, OptionalExtension, Result, params};
use std::collections::HashMap;
use std::path::Path;

pub mod folder;

#[cfg(windows)]
fn single_link(path: &Path) -> bool {
    std::fs::File::open(path)
        .and_then(winapi_util::file::information)
        .is_ok_and(|info| info.number_of_links() == 1)
}

#[cfg(unix)]
fn single_link(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    path.metadata().is_ok_and(|meta| meta.nlink() == 1)
}

pub(super) fn reconnect(
    conn: &Connection,
    root_id: i64,
    root: &Path,
    rel: &str,
    file: &FileInfo,
    seen: i64,
) -> Result<Option<i64>> {
    let Some(identity) = &file.identity else {
        return Ok(None);
    };
    // An ID can be reused. Require a matching creation time or previously recorded digest too.
    type Candidate = (i64, String, Option<String>, Option<i64>, bool);
    let candidate = conn
        .prepare_cached(
            "SELECT id, coalesce(missing_path, rel_path), hash, created_ns, missing_path IS NOT NULL
         FROM assets WHERE root_id = ?1 AND file_identity = ?2 AND size = ?3 AND mtime = ?4 AND seen <= ?5
         AND (SELECT count(*) FROM assets WHERE root_id = ?1 AND file_identity = ?2) = 1",
        )?
        .query_row(params![root_id, identity, file.size, file.mtime, seen], |r| {
            Candidate::try_from(r)
        })
        .optional()?;
    let Some((id, old, hash, birth, missing)) = candidate else {
        return Ok(None);
    };
    if file.mtime == 0 || birth != file.created_ns || (birth.is_none() && hash.is_none()) {
        return Ok(None);
    }
    if old == rel && !missing {
        return Ok(None);
    }
    if old != rel
        && !std::fs::symlink_metadata(root.join(&old)).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        return Ok(None);
    }
    let path = root.join(rel);
    if !single_link(&path) {
        return Ok(None);
    }
    // A duplicated file in the old index makes automatic attribution ambiguous.
    if conn
        .prepare_cached(
            "SELECT 1 FROM assets WHERE root_id = ?1 AND size = ?2 AND id != ?3
        AND ((?4 IS NOT NULL AND hash = ?4) OR (mtime = ?5 AND (hash IS NULL OR ?4 IS NULL))) LIMIT 1",
        )?
        .exists(params![root_id, file.size, id, hash, file.mtime])?
    {
        return Ok(None);
    }
    if let Some(expected) = hash
        && crate::dupes::hash_file(&path).ok().as_ref() != Some(&expected)
    {
        return Ok(None);
    }
    let Ok(meta) = std::fs::symlink_metadata(&path) else {
        return Ok(None);
    };
    if !meta.is_file() {
        return Ok(None);
    }
    let mut current = FileInfo::from_metadata(&meta);
    current.identify(&path);
    if &current != file {
        return Ok(None);
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let ext = ext_of(name);
    let changed = conn.execute(
        "UPDATE assets SET rel_path=?2, name=?3, ext=?4, kind=?5, seen=?6, missing_path=NULL, missing_ignored=0 WHERE id=?1 AND seen<=?6",
        params![id, rel, name, ext, kind_of(&ext), seen],
    )?;
    Ok((changed == 1).then_some(id))
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Missing {
    id: i64,
    root_id: i64,
    rel_path: String,
    path: String,
    size: i64,
    ignored: bool,
    // The scan clock is in nanoseconds, beyond the range of exact JavaScript numbers.
    revision: String,
}

pub fn list(conn: &Connection) -> Result<Vec<Missing>> {
    conn.prepare(
        "SELECT a.id, r.path, a.missing_path, a.size, a.root_id, a.missing_ignored, a.seen
                  FROM assets a JOIN roots r ON r.id=a.root_id
                  WHERE a.missing_path IS NOT NULL ORDER BY r.path, a.missing_path",
    )?
    .query_map([], |r| {
        let root: String = r.get(1)?;
        let rel: String = r.get(2)?;
        if crate::kind::ignored_rel(&rel, || false) {
            return Ok(None);
        }
        Ok(Some(Missing {
            id: r.get(0)?,
            root_id: r.get(4)?,
            path: db::abs_path(&root, &rel).display().to_string(),
            rel_path: rel,
            size: r.get(3)?,
            ignored: r.get(5)?,
            revision: r.get::<_, i64>(6)?.to_string(),
        }))
    })?
    .filter_map(Result::transpose)
    .collect()
}

/// Delete only the reviewed missing records. A scan can reconnect an ID and even lose it
/// again while the dialog is open, so compare the full snapshot, including its scan clock.
pub fn forget(conn: &mut Connection, files: &[Missing]) -> Result<usize> {
    let tx = conn.transaction()?;
    let mut reviewed: HashMap<_, _> = files.iter().map(|file| (file.id, file)).collect();
    let mut changed = 0;
    {
        let mut delete = tx.prepare("DELETE FROM assets WHERE id=?1 AND missing_path IS NOT NULL")?;
        for current in list(&tx)? {
            if reviewed.remove(&current.id) == Some(&current) {
                changed += delete.execute([current.id])?;
            }
        }
    }
    tx.commit()?;
    Ok(changed)
}

/// Ignore only the missing records the user reviewed. A reconnected file, even if it subsequently
/// went missing again, has a newer scan clock. No permanent rule is installed for the directory.
pub fn set_ignored(conn: &mut Connection, files: &[Missing], ignored: bool) -> Result<usize> {
    let tx = conn.transaction()?;
    let mut changed = 0;
    {
        let mut update = tx.prepare(
            "UPDATE assets SET missing_ignored=?1 WHERE id=?2 AND root_id=?3 AND missing_path=?4
             AND seen=?5 AND missing_ignored<>?1",
        )?;
        for file in files {
            changed += update.execute(params![ignored, file.id, file.root_id, file.rel_path, file.revision])?;
        }
    }
    tx.commit()?;
    Ok(changed)
}

/// A replacement row is consumed by the original ID. Never discard edits belonging to that row.
fn protected(conn: &Connection, target: i64) -> Result<bool> {
    conn.prepare_cached(
        "SELECT 1 FROM assets WHERE id=?1 AND favorite<>0
         UNION ALL SELECT 1 FROM asset_meta WHERE asset_id=?1 AND (rating>0 OR note IS NOT NULL)
         UNION ALL SELECT 1 FROM asset_tags WHERE asset_id=?1
         UNION ALL SELECT 1 FROM tag_suggestions WHERE asset_id=?1
         UNION ALL SELECT 1 FROM hidden_assets WHERE asset_id=?1
         UNION ALL SELECT 1 FROM collection_assets WHERE asset_id=?1
         UNION ALL SELECT 1 FROM pack_assets WHERE asset_id=?1
         UNION ALL SELECT 1 FROM packs WHERE cover_id=?1
         UNION ALL SELECT 1 FROM project_assets WHERE asset_id=?1
         UNION ALL SELECT 1 FROM export_receipts WHERE asset_id=?1
         UNION ALL SELECT 1 FROM licenses WHERE asset_id=?1 OR document_id=?1
         UNION ALL SELECT 1 FROM sprite_sheets WHERE asset_id=?1
         UNION ALL SELECT 1 FROM pending_duplicates WHERE keep_id=?1 OR remove_id=?1",
    )?
    .exists([target])
}

/// Manual recovery only consumes an unannotated indexed row. The missing asset keeps
/// its ID and all user data. Neither the old nor the chosen file is ever written.
pub fn relink(conn: &mut Connection, id: i64, target: i64, path: &str, stamp: i64) -> std::result::Result<(), String> {
    let tx = conn.transaction().map_err(err)?;
    let a = db::asset(&tx, target)?;
    let current = Path::new(&a.path);
    let meta = std::fs::symlink_metadata(current).map_err(err)?;
    let mut file = FileInfo::from_metadata(&meta);
    file.identify(current);
    let valid = tx
        .prepare("SELECT 1 FROM available_assets WHERE id=?1 AND file_identity IS ?2 AND created_ns IS ?3")
        .map_err(err)?
        .exists(params![target, file.identity, file.created_ns])
        .map_err(err)?;
    if !valid
        || !meta.is_file()
        || path != a.path
        || stamp != a.cache_stamp
        || file.size != a.size
        || file.mtime != a.mtime
    {
        return Err("The selected file changed. Rescan the folder and try again.".into());
    }
    if protected(&tx, target).map_err(err)? {
        return Err("This file already has saved metadata. Choose a file without edits.".into());
    }
    adopt(&tx, id, target, &a.rel_path)?;
    tx.commit().map_err(err)
}

/// Used by both individual and folder relinks, inside the caller's transaction.
fn adopt(tx: &Connection, id: i64, target: i64, rel: &str) -> std::result::Result<(), String> {
    tx.execute("UPDATE assets SET rel_path='/relink/' || id WHERE id=?1", [target])
        .map_err(err)?;
    let n = tx
        .execute(
            "UPDATE assets SET
        (root_id,name,ext,kind,size,mtime,width,height,hash,file_identity,created_ns) =
        (SELECT root_id,name,ext,kind,size,mtime,width,height,hash,file_identity,created_ns FROM assets WHERE id=?2),
        rel_path=?3, missing_path=NULL, missing_ignored=0, seen=?4, replacement=-1-(random() & 4503599627370495)
        WHERE id=?1 AND missing_path IS NOT NULL",
            params![id, target, rel, super::seen_now()],
        )
        .map_err(err)?;
    if n != 1 {
        return Err("This asset is no longer missing.".into());
    }
    super::clear_derived(tx, id).map_err(err)?;
    tx.execute(
        "UPDATE audio_info SET asset_id=?1, mtime=(SELECT cache_stamp FROM assets WHERE id=?1) WHERE asset_id=?2",
        params![id, target],
    )
    .map_err(err)?;
    tx.execute("DELETE FROM assets WHERE id=?1", [target]).map_err(err)?;
    Ok(())
}
