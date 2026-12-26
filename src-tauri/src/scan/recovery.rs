//! Reconnect a moved file before issuing a new ID. Only match within the same root.
//! A missing path alone, a matching filename or matching timestamps are insufficient.
use super::{FileInfo, ext_of, kind_of};
use rusqlite::{Connection, OptionalExtension, Result, params};
use std::path::Path;

pub(crate) mod maintenance;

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
        "UPDATE assets SET rel_path=?2, name=?3, ext=?4, kind=?5, seen=?6, missing_path=NULL WHERE id=?1 AND seen<=?6",
        params![id, rel, name, ext, kind_of(&ext), seen],
    )?;
    Ok((changed == 1).then_some(id))
}

#[cfg(test)]
#[derive(serde::Serialize)]
pub struct Missing {
    id: i64,
    path: String,
    size: i64,
}

#[cfg(test)]
pub fn list(conn: &Connection) -> Result<Vec<Missing>> {
    conn.prepare(
        "SELECT a.id, r.path, a.missing_path, a.size FROM assets a JOIN roots r ON r.id=a.root_id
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
            path: crate::db::abs_path(&root, &rel).display().to_string(),
            size: r.get(3)?,
        }))
    })?
    .filter_map(Result::transpose)
    .collect()
}

#[cfg(test)]
pub fn forget(conn: &Connection, id: i64) -> Result<bool> {
    Ok(conn.execute("DELETE FROM assets WHERE id=?1 AND missing_path IS NOT NULL", [id])? == 1)
}

/// Manual recovery only consumes an unannotated indexed row. The missing asset keeps
/// its ID and all user data. Neither the old nor the chosen file is ever written.
pub fn relink(conn: &mut Connection, id: i64, target: i64, path: &str, stamp: i64) -> std::result::Result<(), String> {
    use crate::{db, err};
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
    if a.favorite
        || a.rating > 0
        || !a.tags.is_empty()
        || !a.suggested.is_empty()
        || tx
            .prepare(
                "SELECT 1 FROM collection_assets WHERE asset_id=?1
            UNION ALL SELECT 1 FROM pack_assets WHERE asset_id=?1
            UNION ALL SELECT 1 FROM project_assets WHERE asset_id=?1
            UNION ALL SELECT 1 FROM export_receipts WHERE asset_id=?1
            UNION ALL SELECT 1 FROM licenses WHERE asset_id=?1 OR document_id=?1
            UNION ALL SELECT 1 FROM sprite_sheets WHERE asset_id=?1
            UNION ALL SELECT 1 FROM asset_meta WHERE asset_id=?1 AND note IS NOT NULL",
            )
            .map_err(err)?
            .exists([target])
            .map_err(err)?
    {
        return Err("This file already has saved metadata. Choose a file without edits.".into());
    }
    tx.execute("UPDATE assets SET rel_path='/relink/' || id WHERE id=?1", [target])
        .map_err(err)?;
    let n = tx
        .execute(
            "UPDATE assets SET
        (root_id,name,ext,kind,size,mtime,width,height,hash,file_identity,created_ns) =
        (SELECT root_id,name,ext,kind,size,mtime,width,height,hash,file_identity,created_ns FROM assets WHERE id=?2),
        rel_path=?3, missing_path=NULL, seen=?4, replacement=-1-(random() & 4503599627370495)
        WHERE id=?1 AND missing_path IS NOT NULL",
            params![id, target, a.rel_path, super::seen_now()],
        )
        .map_err(err)?;
    if n != 1 {
        return Err("This asset is no longer missing.".into());
    }
    super::clear_derived(&tx, id).map_err(err)?;
    tx.execute(
        "UPDATE audio_info SET asset_id=?1, mtime=(SELECT cache_stamp FROM assets WHERE id=?1) WHERE asset_id=?2",
        params![id, target],
    )
    .map_err(err)?;
    tx.execute("DELETE FROM assets WHERE id=?1", [target]).map_err(err)?;
    tx.commit().map_err(err)
}
