//! Reconnect a moved file before issuing a new ID. Only match within the same root.
//! A missing path alone, a matching filename or matching timestamps are insufficient.
use super::{FileInfo, ext_of, kind_of};
use rusqlite::{Connection, OptionalExtension, Result, params};
use std::path::Path;

pub(crate) mod maintenance;

#[cfg(windows)]
pub(crate) fn single_link(path: &Path) -> bool {
    std::fs::File::open(path)
        .and_then(winapi_util::file::information)
        .is_ok_and(|info| info.number_of_links() == 1)
}

#[cfg(unix)]
pub(crate) fn single_link(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    path.metadata().is_ok_and(|meta| meta.nlink() == 1)
}

#[derive(PartialEq)]
pub(super) struct Candidate {
    id: i64,
    old: String,
    hash: Option<String>,
}

/// Snapshot the evidence while holding SQLite. Re-read it before applying a match.
pub(super) fn candidate(
    conn: &Connection,
    root_id: i64,
    rel: &str,
    file: &FileInfo,
    seen: i64,
) -> Result<Option<Candidate>> {
    let Some(identity) = &file.identity else {
        return Ok(None);
    };
    // An ID can be reused. Require a matching creation time or previously recorded digest too.
    type Row = (i64, String, Option<String>, Option<i64>, bool);
    let candidate = conn
        .prepare_cached(
            "SELECT id, coalesce(missing_path, rel_path), hash, created_ns, missing_path IS NOT NULL
         FROM assets WHERE root_id = ?1 AND file_identity = ?2 AND size = ?3 AND mtime = ?4 AND seen <= ?5
         AND (missing_path IS NOT NULL OR rel_path != ?6)
         AND (SELECT count(*) FROM assets WHERE root_id = ?1 AND file_identity = ?2) = 1",
        )?
        .query_row(params![root_id, identity, file.size, file.mtime, seen, rel], |r| {
            Row::try_from(r)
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
    Ok(Some(Candidate { id, old, hash }))
}

/// Within one write transaction, moves only change paths. Reuse the evidence
/// for equal-sized files until a new or edited file could change the counts.
#[derive(Default)]
pub(super) struct Matches {
    size: Option<i64>,
    by_hash: std::collections::HashMap<String, usize>,
    by_time: std::collections::HashMap<i64, (usize, bool)>,
}

impl Matches {
    pub fn inserted(&mut self, file: &FileInfo) {
        if self.size == Some(file.size) {
            // Inserts have no digest. An ambiguous return may add another row
            // with the same timestamp in this very batch.
            let entry = self.by_time.entry(file.mtime).or_default();
            entry.0 += 1;
            entry.1 = true;
        }
    }

    pub fn ambiguous(&mut self, conn: &Connection, root: i64, file: &FileInfo, proof: &Candidate) -> Result<bool> {
        if self.size != Some(file.size) {
            self.by_hash.clear();
            self.by_time.clear();
            let mut stmt = conn.prepare_cached("SELECT mtime,hash FROM assets WHERE root_id=?1 AND size=?2")?;
            let mut rows = stmt.query(params![root, file.size])?;
            while let Some(row) = rows.next()? {
                let entry = self.by_time.entry(row.get(0)?).or_default();
                entry.0 += 1;
                if let Some(hash) = row.get::<_, Option<String>>(1)? {
                    *self.by_hash.entry(hash).or_default() += 1;
                } else {
                    entry.1 = true;
                }
            }
            self.size = Some(file.size);
        }
        // The candidate itself is included. Two known hashes supersede timestamp similarity.
        let Some(&(count, unhashed)) = self.by_time.get(&file.mtime) else {
            return Ok(true);
        };
        Ok(match &proof.hash {
            Some(hash) => unhashed || self.by_hash.get(hash) != Some(&1),
            None => count > 1,
        })
    }
}

impl Candidate {
    pub(super) fn verify(&self, root: &Path, rel: &str, file: &FileInfo) -> bool {
        if self.old != rel
            && !std::fs::symlink_metadata(root.join(&self.old)).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
        {
            return false;
        }
        let path = root.join(rel);
        if !single_link(&path) {
            return false;
        }
        if let Some(expected) = &self.hash
            && crate::dupes::hash_file(&path).ok().as_ref() != Some(expected)
        {
            return false;
        }
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            return false;
        };
        if !meta.is_file() {
            return false;
        }
        let mut current = FileInfo::from_metadata(&meta);
        current.identify(&path);
        &current == file
    }
}

pub(super) fn reconnect(
    conn: &Connection,
    root_id: i64,
    rel: &str,
    file: &FileInfo,
    seen: i64,
    proof: &Candidate,
    matches: &mut Matches,
) -> Result<Option<i64>> {
    if candidate(conn, root_id, rel, file, seen)?.as_ref() != Some(proof)
        || matches.ambiguous(conn, root_id, file, proof)?
    {
        return Ok(None);
    }
    let id = proof.id;
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let ext = ext_of(name);
    let changed = conn.execute(
        "UPDATE assets SET rel_path=?2, name=?3, ext=?4, kind=?5, seen=?6, missing_path=NULL WHERE id=?1 AND seen<=?6",
        params![id, rel, name, ext, kind_of(&ext), seen],
    )?;
    Ok((changed == 1).then_some(id))
}

#[test]
fn batched_matches_agree_with_the_original_ambiguity_check() {
    let conn = crate::db::open_memory();
    conn.execute("INSERT INTO roots(path) VALUES ('test')", []).unwrap();
    conn.execute_batch(
        "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime,seen,hash) VALUES
        (1,'a','a','txt','other',1,10,1,'one'),
        (1,'b','b','txt','other',1,10,1,'two'),
        (1,'c','c','txt','other',1,11,1,'one'),
        (1,'d','d','txt','other',1,12,1,NULL),
        (1,'e','e','txt','other',1,12,1,'three'),
        (1,'f','f','txt','other',2,12,1,'three'),
        (1,'g','g','txt','other',1,13,1,NULL)",
    )
    .unwrap();
    let mut matches = Matches::default();
    let mut stmt = conn
        .prepare("SELECT id,size,mtime,hash FROM assets ORDER BY id")
        .unwrap();
    let mut rows = stmt.query([]).unwrap();
    while let Some(row) = rows.next().unwrap() {
        let file = FileInfo {
            size: row.get(1).unwrap(),
            mtime: row.get(2).unwrap(),
            identity: None,
            created_ns: None,
        };
        let proof = Candidate {
            id: row.get(0).unwrap(),
            old: String::new(),
            hash: row.get(3).unwrap(),
        };
        let expected = conn
            .prepare(
                "SELECT 1 FROM assets WHERE root_id=1 AND size=?1 AND id!=?2
        AND ((?3 IS NOT NULL AND hash=?3) OR (mtime=?4 AND (hash IS NULL OR ?3 IS NULL))) LIMIT 1",
            )
            .unwrap()
            .exists(params![file.size, proof.id, proof.hash, file.mtime])
            .unwrap();
        assert_eq!(matches.ambiguous(&conn, 1, &file, &proof).unwrap(), expected);
    }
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
