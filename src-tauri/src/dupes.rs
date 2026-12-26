//! Duplicate detection: only files whose size collides get hashed, and hashes are kept until the file changes.

mod cache;
pub mod journal;
pub use cache::Cache;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use notify_debouncer_full::file_id::get_file_id;
use rusqlite::{Connection, Result, params};

use crate::db::{self, abs_path};

const SIZE_LIMIT: usize = 128;
type Candidate = (i64, i64, i64, PathBuf);

#[cfg(test)]
pub fn unhashed(conn: &Connection) -> Result<Vec<Candidate>> {
    candidates(conn, None)
}

/// Probe the covering size index first. Few collisions need only a few
/// lookups. For many scattered sizes, avoid random reads of the whole table.
fn candidates(conn: &Connection, scope: Option<&str>) -> Result<Vec<Candidate>> {
    let collisions;
    let scope = if scope.is_none() {
        let sizes = conn
            .prepare("SELECT size FROM assets WHERE size>0 GROUP BY size HAVING count(*)>1 LIMIT ?1")?
            .query_map([SIZE_LIMIT as i64 + 1], |r| r.get(0))?
            .collect::<Result<Vec<i64>>>()?;
        if sizes.is_empty() {
            return Ok(Vec::new());
        }
        collisions = (sizes.len() <= SIZE_LIMIT).then(|| serde_json::json!(sizes).to_string());
        collisions.as_deref()
    } else {
        scope
    };
    // The probe included missing records. Count only live files before hashing.
    let (source, filter) = if scope.is_some() {
        ("", "AND size IN (SELECT value FROM json_each(?1))")
    } else {
        ("NOT INDEXED", "")
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT a.id, a.size, a.cache_stamp, r.path, a.rel_path FROM assets a {source} JOIN roots r ON r.id = a.root_id
         WHERE a.missing_path IS NULL AND a.hash IS NULL AND a.size IN (
           SELECT size FROM assets {source} WHERE missing_path IS NULL AND size>0 {filter}
           GROUP BY size HAVING count(*)>1)"
    ))?;
    stmt.query_map(rusqlite::params_from_iter(scope), |r| {
        let root: String = r.get(3)?;
        let rel: String = r.get(4)?;
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, abs_path(&root, &rel)))
    })?
    .collect()
}

pub fn hash_file(path: &Path) -> std::io::Result<String> {
    let mut h = blake3::Hasher::new();
    h.update_reader(std::fs::File::open(path)?)?;
    Ok(h.finalize().to_hex().to_string())
}

/// Stores hashes of the file versions (size, mtime) they were computed from; a file that changed since keeps no hash.
pub fn store(conn: &Connection, hashes: &[(i64, i64, i64, String)]) -> Result<()> {
    let mut update = conn.prepare_cached(
        "UPDATE assets SET hash = ?4 WHERE id = ?1 AND size = ?2 AND cache_stamp = ?3 AND missing_path IS NULL",
    )?;
    for (id, size, mtime, hash) in hashes {
        update.execute(params![id, size, mtime, hash])?;
    }
    Ok(())
}

const BATCH: usize = 500;

/// Hashes `todo` [`BATCH`] files at a time and stores each batch in one transaction. The lock is only held
/// while a batch is written, so scans and UI commands get in between. Unreadable files are skipped.
fn hash_and_store(db: &Mutex<Connection>, todo: &[Candidate], started: i64) -> Result<bool> {
    let mut complete = true;
    for batch in todo.chunks(BATCH) {
        // On a thread of its own at low priority (see low_priority); this one stores, with the lock.
        let hashes: Vec<_> = std::thread::scope(|s| {
            s.spawn(|| {
                crate::low_priority();
                batch
                    .iter()
                    .filter_map(|(id, size, mtime, p)| hash_file(p).ok().map(|h| (*id, *size, *mtime, h)))
                    .collect()
            })
            .join()
            .unwrap()
        });
        complete &= hashes.len() == batch.len();
        let mut conn = db.lock().unwrap();
        // Never persist a digest across a relink or replacement during I/O.
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if cache::changed(&tx, started)? {
            return Ok(false);
        }
        store(&tx, &hashes)?;
        tx.commit()?;
        drop(conn);
        // The mutex isn't fair: without a pause the next batch can re-lock before a waiting command.
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    Ok(complete)
}

/// Which of `copies` (id and path) can go to the trash as copies of `keep`. `keep` itself is left out, and none can go
/// if one is the same file as `keep` or as another copy (reached by two paths: a junction, a mapped drive, a hard
/// link), or isn't byte for byte identical to `keep` anymore.
pub fn trashable(keep: (i64, &Path), copies: &[(i64, PathBuf)]) -> std::result::Result<(Vec<i64>, String), String> {
    let want = hash_file(keep.1).map_err(|e| e.to_string())?;
    // By volume and file id, not canonical path: one file can canonicalize differently (Z:\ vs \\nas\share).
    let mut files = vec![(get_file_id(keep.1).map_err(|e| e.to_string())?, keep.1)];
    let mut ids = Vec::new();
    for (id, p) in copies.iter().filter(|(id, _)| *id != keep.0) {
        let file = get_file_id(p).map_err(|e| e.to_string())?;
        if let Some((_, other)) = files.iter().find(|(f, _)| *f == file) {
            return Err(format!(
                "{} is the same file as {}, not a copy of it, so nothing was moved.",
                p.display(),
                other.display()
            ));
        }
        if hash_file(p).map_err(|e| e.to_string())? != want {
            return Err(format!("{} is no longer identical, so nothing was moved.", p.display()));
        }
        files.push((file, p));
        ids.push(*id);
    }
    Ok((ids, want))
}

#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
pub struct DupGroup {
    #[serde(skip)]
    size: i64,
    pub hash: String,
    pub ids: Vec<i64>,
}

#[cfg(test)]
pub fn groups(conn: &Connection) -> Result<Vec<DupGroup>> {
    grouped(conn, None)
}

/// GROUP BY size, hash already eliminates singletons. Avoid a second size pass.
fn grouped(conn: &Connection, scope: Option<&str>) -> Result<Vec<DupGroup>> {
    let (source, filter) = if scope.is_some() {
        ("", "AND size IN (SELECT value FROM json_each(?1))")
    } else {
        ("NOT INDEXED", "")
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT hash, group_concat(id), size FROM assets {source}
         WHERE missing_path IS NULL AND size>0 {filter} AND hash IS NOT NULL AND hash NOT IN (SELECT hash FROM ignored_dups)
         GROUP BY size, hash HAVING count(*) > 1 ORDER BY size * (count(*) - 1) DESC, size, hash"
    ))?;
    stmt.query_map(rusqlite::params_from_iter(scope), |r| {
        let ids: String = r.get(1)?;
        Ok(DupGroup {
            size: r.get(2)?,
            hash: r.get(0)?,
            ids: ids.split(',').filter_map(|i| i.parse().ok()).collect(),
        })
    })?
    .collect()
}

pub fn set_ignored(conn: &Connection, hash: &str, ignored: bool) -> Result<()> {
    let sql = if ignored {
        "INSERT OR IGNORE INTO ignored_dups (hash) VALUES (?1)"
    } else {
        "DELETE FROM ignored_dups WHERE hash = ?1"
    };
    conn.execute(sql, [hash]).map(|_| ())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    references: Vec<String>,
    grid_conflict: bool,
    protected: bool,
}

pub fn review(db: &Mutex<Connection>, keep: i64, mut remove: Vec<i64>) -> std::result::Result<Review, String> {
    let references = crate::copy::references(db, &remove)?;
    let conn = db.lock().unwrap();
    let copies = db::assets(&conn, Some(&remove)).map_err(crate::err)?;
    let protected = crate::projects::protected(&conn, &copies).map_err(crate::err)?;
    remove.push(keep);
    let grid_conflict = grid_conflict(&conn, &remove).map_err(crate::err)?;
    Ok(Review {
        references,
        grid_conflict,
        protected,
    })
}

fn grid_conflict(conn: &Connection, ids: &[i64]) -> Result<bool> {
    conn.prepare("SELECT DISTINCT cols,rows,fps FROM sprite_sheets WHERE asset_id IN (SELECT value FROM json_each(?1)) LIMIT 1 OFFSET 1")?
        .exists([serde_json::json!(ids).to_string()])
}

/// Check the whole set before the first filesystem change. Keep the watcher and
/// license edits out until each successful trash operation commits its own merge.
pub fn consolidate(
    conn: &mut Connection,
    kept: &db::Asset,
    copies: &[db::Asset],
    digest: &str,
    mut trash: impl FnMut(&db::Asset) -> std::result::Result<(), String>,
) -> std::result::Result<usize, String> {
    use crate::err;
    let verify = |item: &db::Asset| {
        if !crate::scan::matches_stamp(Path::new(&item.path), item.size, item.mtime) {
            return Err("File changed during duplicate verification. Rescan the folder and try again.".to_string());
        }
        Ok(())
    };
    let mut ids = Vec::new();
    for item in std::iter::once(kept).chain(copies) {
        verify(item)?;
        let current = db::asset(conn, item.id)?;
        if current.path != item.path || current.size != item.size || current.cache_stamp != item.cache_stamp {
            return Err("Duplicate changed during verification. Try again.".into());
        }
        ids.push(item.id);
    }
    if crate::projects::protected(conn, copies).map_err(err)? {
        return Err("Cannot trash files in registered project folders.".into());
    }
    if grid_conflict(conn, &ids).map_err(err)? {
        return Err("These copies have different saved sprite grids. Resolve them before removing duplicates.".into());
    }
    let conflicts = conn
        .prepare(
            "SELECT DISTINCT license,attribution,reviewed,document_id,document_stamp,document_size
         FROM licenses WHERE asset_id IN (SELECT value FROM json_each(?1)) LIMIT 1 OFFSET 1",
        )
        .map_err(err)?
        .exists([serde_json::to_string(&ids).map_err(err)?])
        .map_err(err)?;
    if conflicts {
        return Err("These copies have different license overrides. Resolve them before removing duplicates.".into());
    }
    for copy in copies {
        verify(kept)?;
        verify(copy)?;
        journal::begin(conn, kept, copy, digest).map_err(err)?;
        let outcome = (|| {
            let tx = conn.transaction().map_err(err)?;
            // Stage the entire merge first so SQL failures cannot trash the file.
            merge_and_forget(&tx, kept.id, copy.id).map_err(err)?;
            verify(kept)?;
            verify(copy)?;
            trash(copy)?;
            tx.commit().map_err(err)
        })();
        // On any failure the transaction has already rolled back. An intact
        // original can be retried immediately. Otherwise retain crash recovery.
        if let Err(e) = outcome {
            if Path::new(&copy.path).exists() {
                journal::clear(conn, copy.id).map_err(err)?;
            }
            return Err(e);
        }
    }
    Ok(copies.len())
}

/// Transfer compatible edits and relationships before deleting the source row.
fn merge_and_forget(conn: &Connection, keep: i64, remove: i64) -> Result<()> {
    conn.execute("INSERT OR IGNORE INTO project_assets(project_id,asset_id) SELECT project_id,?1 FROM project_assets WHERE asset_id=?2",params![keep,remove])?;
    conn.execute(
        "UPDATE export_receipts SET asset_id=?1 WHERE asset_id=?2",
        params![keep, remove],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO pack_assets(pack_id,asset_id) SELECT pack_id,?1 FROM pack_assets WHERE asset_id=?2",
        params![keep, remove],
    )?;
    conn.execute("UPDATE packs SET cover_id=?1 WHERE cover_id=?2", params![keep, remove])?;
    conn.execute(
        "INSERT OR IGNORE INTO sprite_sheets(asset_id,cols,rows,fps)
        SELECT ?1,cols,rows,fps FROM sprite_sheets WHERE asset_id=?2",
        params![keep, remove],
    )?;
    // Duplicate overrides are identical by preflight. Otherwise move the only one.
    conn.execute(
        "UPDATE licenses SET asset_id=?1 WHERE asset_id=?2 AND NOT EXISTS(SELECT 1 FROM licenses WHERE asset_id=?1)",
        params![keep, remove],
    )?;
    // Byte-identical documents can have different timestamps. Carry the review
    // forward only for the exact indexed revision that the user confirmed.
    conn.execute(
        "UPDATE licenses SET document_id=?1,
         document_stamp=CASE WHEN document_stamp=(SELECT cache_stamp FROM assets WHERE id=?2)
             AND document_size=(SELECT size FROM assets WHERE id=?2)
             THEN (SELECT cache_stamp FROM assets WHERE id=?1) ELSE document_stamp END,
         reviewed=CASE WHEN document_stamp=(SELECT cache_stamp FROM assets WHERE id=?2)
             AND document_size=(SELECT size FROM assets WHERE id=?2) THEN reviewed ELSE 0 END
         WHERE document_id=?2",
        params![keep, remove],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO asset_tags (asset_id, tag) SELECT ?1, tag FROM asset_tags WHERE asset_id = ?2",
        params![keep, remove],
    )?;
    conn.execute(
        "UPDATE assets SET favorite = 1 WHERE id = ?1 AND (SELECT favorite FROM available_assets WHERE id = ?2) = 1",
        params![keep, remove],
    )?;
    conn.execute(
        "INSERT INTO asset_meta (asset_id, rating, note) SELECT ?1, rating, note FROM asset_meta WHERE asset_id = ?2
         ON CONFLICT (asset_id) DO UPDATE SET
           rating = max(rating, excluded.rating),
           note = CASE WHEN note IS NULL OR note = excluded.note THEN excluded.note
                       WHEN excluded.note IS NULL THEN note
                       ELSE substr(note || char(10) || char(10) || excluded.note, 1, ?3) END",
        // Cut at the note limit (the kept note is never cut, it's at most that long), so it stays editable.
        params![keep, remove, db::NOTE_MAX as i64],
    )?;
    conn.execute(
        "INSERT OR IGNORE INTO collection_assets (collection_id, asset_id)
         SELECT collection_id, ?1 FROM collection_assets WHERE asset_id = ?2",
        params![keep, remove],
    )?;
    conn.execute("DELETE FROM assets WHERE id = ?1", [remove]).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, scan};
    use std::fs;

    #[test]
    fn failed_staging_can_be_retried_without_restarting() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["a.png", "b.png"] {
            fs::write(root.join(name), "same").unwrap();
        }
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, root);
        let keep = db::asset(&conn, 1).unwrap();
        let copies = [db::asset(&conn, 2).unwrap()];
        let digest = hash_file(Path::new(&keep.path)).unwrap();
        db::set_note(&conn, 2, "transferred").unwrap();
        conn.execute_batch(
            "CREATE TEMP TRIGGER reject_merge BEFORE DELETE ON assets
            BEGIN SELECT RAISE(ABORT, 'cannot stage'); END;",
        )
        .unwrap();
        let failure = consolidate(&mut conn, &keep, &copies, &digest, |_| panic!("trash before staging")).unwrap_err();
        assert!(failure.contains("cannot stage"));
        assert!(
            !conn
                .prepare("SELECT 1 FROM pending_duplicates")
                .unwrap()
                .exists([])
                .unwrap()
        );
        assert!(Path::new(&copies[0].path).exists());
        assert!(!db::notes(&conn).unwrap().contains_key(&1));
        conn.execute_batch("DROP TRIGGER reject_merge").unwrap();
        assert_eq!(consolidate(&mut conn, &keep, &copies, &digest, |_| Ok(())).unwrap(), 1);
        assert_eq!(db::notes(&conn).unwrap()[&1], "transferred");
    }

    #[test]
    fn interrupted_cleanup_recovers_once_without_moving_another_file() {
        for scenario in ["moved", "both present", "changed keeper", "restored backup"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("images");
            fs::create_dir(&root).unwrap();
            for n in ["a.png", "b.png"] {
                fs::write(root.join(n), "same").unwrap();
            }
            let path = dir.path().join("library.db");
            let mut conn = db::open(&path).unwrap();
            conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
                .unwrap();
            scan::tests::scan(&mut conn, 1, &root);
            let keep = db::asset(&conn, 1).unwrap();
            let copy = db::asset(&conn, 2).unwrap();
            let digest = hash_file(Path::new(&keep.path)).unwrap();
            db::set_note(&conn, 1, "first").unwrap();
            db::set_note(&conn, 2, "second").unwrap();
            let sheet = db::SpriteSheet {
                cols: 3,
                rows: 2,
                fps: 8,
            };
            db::set_sprite_sheet(&conn, 2, sheet).unwrap();
            journal::begin(&conn, &keep, &copy, &digest).unwrap();
            let tx = conn.transaction().unwrap();
            merge_and_forget(&tx, 1, 2).unwrap();
            if scenario != "both present" {
                fs::rename(&copy.path, dir.path().join("trash")).unwrap();
            }
            drop(tx); // Simulate process death before commit.
            drop(conn);
            if scenario == "changed keeper" {
                fs::write(&keep.path, "edit").unwrap();
            }
            let mut conn = db::open(&path).unwrap();
            journal::recover(&mut conn, scenario == "restored backup").unwrap();
            journal::recover(&mut conn, false).unwrap();
            assert!(Path::new(&keep.path).exists());
            assert_eq!(Path::new(&copy.path).exists(), scenario == "both present");
            assert!(
                !conn
                    .prepare("SELECT 1 FROM pending_duplicates")
                    .unwrap()
                    .exists([])
                    .unwrap()
            );
            if scenario == "moved" {
                assert_eq!(db::notes(&conn).unwrap()[&1], "first\n\nsecond");
                assert_eq!(db::sprite_sheet(&conn, 1).unwrap(), Some(sheet));
                assert!(db::asset(&conn, 2).is_err());
            } else {
                assert_eq!(db::notes(&conn).unwrap().len(), 2);
                assert_eq!(db::sprite_sheet(&conn, 2).unwrap(), Some(sheet));
            }
        }
    }

    #[test]
    fn warn_only_for_referenced_paths_and_block_grid_conflicts_before_trash() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for n in ["a.png", "b.png"] {
            fs::write(root.join(n), "same").unwrap();
        }
        fs::write(root.join("scene.mtl"), "map_Kd b.png").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, root);
        let files = db::assets(&conn, None).unwrap();
        let file = |name: &str| files.iter().find(|a| a.name == name).unwrap();
        let keep = file("a.png");
        let copy = file("b.png");
        for (cols, a) in [(2, keep), (3, copy)] {
            db::set_sprite_sheet(&conn, a.id, db::SpriteSheet { cols, rows: 2, fps: 8 }).unwrap();
        }
        let db = Mutex::new(conn);
        let check = review(&db, keep.id, vec![copy.id]).unwrap();
        assert!(check.grid_conflict);
        assert_eq!(check.references.len(), 1);
        assert!(check.references[0].ends_with("scene.mtl → b.png"));
        assert!(review(&db, copy.id, vec![keep.id]).unwrap().references.is_empty());
        assert!(
            consolidate(
                &mut db.into_inner().unwrap(),
                keep,
                std::slice::from_ref(copy),
                "",
                |_| panic!("grid conflict")
            )
            .unwrap_err()
            .contains("sprite")
        );
    }

    #[test]
    fn finds_identical_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        fs::write(r.join("a.png"), "same bytes").unwrap();
        fs::create_dir(r.join("copy")).unwrap();
        fs::write(r.join("copy/a.png"), "same bytes").unwrap();
        fs::write(r.join("b.png"), "diff bytes").unwrap(); // same size, other content
        fs::write(r.join("c.png"), "unique size here").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);

        let todo = unhashed(&conn).unwrap();
        assert_eq!(todo.len(), 3);
        let hashes: Vec<_> = todo
            .iter()
            .map(|(id, size, mtime, p)| (*id, *size, *mtime, hash_file(p).unwrap()))
            .collect();
        store(&conn, &hashes).unwrap();
        assert!(unhashed(&conn).unwrap().is_empty());

        let g = groups(&conn).unwrap();
        assert_eq!(g.len(), 1);
        let names: Vec<String> = g[0]
            .ids
            .iter()
            .map(|id| db::asset(&conn, *id).unwrap().rel_path)
            .collect();
        assert_eq!(names.len(), 2);
        assert!(names.contains(&"a.png".into()) && names.contains(&"copy/a.png".into()));
    }

    #[test]
    fn consolidation_preserves_pack_credits_and_preflights_every_override() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        for name in ["a.png", "b.png", "c.png"] {
            fs::write(r.join(name), "same").unwrap();
        }
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);
        let keep = db::asset(&conn, 1).unwrap();
        let copies = [db::asset(&conn, 2).unwrap(), db::asset(&conn, 3).unwrap()];
        conn.execute_batch("INSERT INTO packs(title,creator,source_url,version,root_id,folder,cover_id) VALUES('Art','','','',1,'',2);
          INSERT INTO pack_assets VALUES(1,2),(1,3);
          INSERT INTO licenses(asset_id,license,attribution,reviewed,tags) VALUES(2,'L1','Pine',1,''),(3,'L2','Pine',1,'');
          INSERT INTO licenses(pack_id,license,attribution,reviewed,tags,document_id,document_stamp,document_size)
          SELECT 1,'L1','Pine',1,'tag',id,cache_stamp,size FROM assets WHERE id=2;").unwrap();
        let conflict = consolidate(
            &mut conn,
            &keep,
            &copies,
            &hash_file(Path::new(&keep.path)).unwrap(),
            |_| panic!("trash called despite conflict"),
        )
        .unwrap_err();
        assert!(conflict.contains("license"));
        conn.execute("UPDATE licenses SET license='L1' WHERE asset_id=3", [])
            .unwrap();
        assert!(
            consolidate(
                &mut conn,
                &keep,
                &copies,
                &hash_file(Path::new(&keep.path)).unwrap(),
                |_| Err("trash unavailable".into())
            )
            .is_err()
        );
        assert_eq!(db::assets(&conn, None).unwrap().len(), 3);
        assert_eq!(crate::rights::list(&conn).unwrap().len(), 3);
        let edited = &copies[1].path;
        let original_time = fs::metadata(edited).unwrap().modified().unwrap();
        fs::write(edited, "changed after the hash check").unwrap();
        assert!(
            consolidate(
                &mut conn,
                &keep,
                &copies,
                &hash_file(Path::new(&keep.path)).unwrap(),
                |_| panic!("trash called for stale batch")
            )
            .is_err()
        );
        fs::write(edited, "same").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(edited)
            .unwrap()
            .set_modified(original_time)
            .unwrap();
        assert_eq!(
            consolidate(
                &mut conn,
                &keep,
                &copies,
                &hash_file(Path::new(&keep.path)).unwrap(),
                |_| Ok(())
            )
            .unwrap(),
            2
        );
        assert_eq!(db::assets(&conn, None).unwrap().len(), 1);
        assert_eq!(
            conn.query_row("SELECT asset_id FROM pack_assets", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row("SELECT cover_id FROM packs", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM licenses WHERE reviewed=1 AND (asset_id=1 OR document_id=1)",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        db::validate(&conn).unwrap();
    }

    #[test]
    fn ignore_and_merge() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        fs::write(r.join("a.png"), "same").unwrap();
        fs::write(r.join("b.png"), "same").unwrap();
        fs::write(r.join("c.png"), "same").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);
        let hashes: Vec<_> = unhashed(&conn)
            .unwrap()
            .iter()
            .map(|(id, size, mtime, p)| (*id, *size, *mtime, hash_file(p).unwrap()))
            .collect();
        store(&conn, &hashes).unwrap();
        let g = groups(&conn).unwrap().remove(0);

        set_ignored(&conn, &g.hash, true).unwrap();
        assert!(groups(&conn).unwrap().is_empty());
        set_ignored(&conn, &g.hash, false).unwrap();
        assert_eq!(groups(&conn).unwrap().len(), 1);

        let (keep, remove, third) = (g.ids[0], g.ids[1], g.ids[2]);
        db::add_tag(&conn, &[keep], "a").unwrap();
        db::add_tag(&conn, &[remove], "b").unwrap();
        db::set_favorite(&conn, &[remove], true).unwrap();
        db::set_rating(&conn, &[keep], 2).unwrap();
        db::set_rating(&conn, &[remove], 4).unwrap();
        db::set_note(&conn, keep, "keep note").unwrap();
        db::set_note(&conn, remove, "copy note").unwrap();
        let c = db::create_collection(&conn, "Level", None).unwrap();
        db::set_in_collection(&conn, c, &[remove], true).unwrap();
        merge_and_forget(&conn, keep, remove).unwrap();

        let kept = db::asset(&conn, keep).unwrap();
        let mut tags = kept.tags.clone();
        tags.sort();
        assert_eq!((tags, kept.favorite), (vec!["a".to_string(), "b".to_string()], true));
        assert_eq!(kept.rating, 4);
        let merged = "keep note\n\ncopy note".to_string();
        assert_eq!(db::notes(&conn).unwrap(), [(keep, merged.clone())].into());
        assert_eq!(db::collections(&conn).unwrap()[0].asset_ids, vec![keep]);
        assert!(db::asset(&conn, remove).is_err());

        // The same note isn't repeated, and a lower rating doesn't lower the kept one.
        db::set_rating(&conn, &[third], 1).unwrap();
        db::set_note(&conn, third, &merged).unwrap();
        merge_and_forget(&conn, keep, third).unwrap();
        assert_eq!(db::asset(&conn, keep).unwrap().rating, 4);
        assert_eq!(db::notes(&conn).unwrap()[&keep], merged);
    }

    #[test]
    fn merged_notes_stay_editable() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        fs::write(r.join("a.png"), "same").unwrap();
        fs::write(r.join("b.png"), "same").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);
        let ids: Vec<i64> = db::assets(&conn, None).unwrap().iter().map(|a| a.id).collect();
        let (keep, remove) = (ids[0], ids[1]);
        let kept_note = "k".repeat(db::NOTE_MAX - 10);
        db::set_note(&conn, keep, &kept_note).unwrap();
        db::set_note(&conn, remove, &"é".repeat(db::NOTE_MAX)).unwrap();
        merge_and_forget(&conn, keep, remove).unwrap();

        let merged = db::notes(&conn).unwrap().remove(&keep).unwrap();
        assert_eq!(merged.chars().count(), db::NOTE_MAX);
        assert!(merged.starts_with(&format!("{kept_note}\n\néééééééé")));
        db::set_note(&conn, keep, &merged).unwrap(); // still saves as is
    }

    #[test]
    fn hash_and_store_spans_batches() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        // All the same size, so all need a hash; one pair is identical.
        for i in 0..BATCH + 10 {
            fs::write(r.join(format!("{i}.png")), format!("{i:04}")).unwrap();
        }
        fs::write(r.join("copy.png"), "0007").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);
        let todo = unhashed(&conn).unwrap();
        assert_eq!(todo.len(), BATCH + 11);
        fs::remove_file(r.join("3.png")).unwrap(); // gone since the scan: skipped, stays unhashed

        cache::track(&conn).unwrap();
        let started = cache::version(&conn).unwrap();
        let db = Mutex::new(conn);
        assert!(!hash_and_store(&db, &todo, started).unwrap());
        let conn = db.into_inner().unwrap();
        let left = unhashed(&conn).unwrap();
        assert_eq!(left.len(), 1);
        assert!(left[0].3.ends_with("3.png"));
        assert_eq!(groups(&conn).unwrap()[0].ids.len(), 2);
    }

    #[test]
    fn a_file_saved_while_hashing_keeps_no_old_hash() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        fs::write(r.join("a.png"), "same").unwrap();
        fs::write(r.join("b.png"), "same").unwrap();
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [r.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, r);
        let todo = unhashed(&conn).unwrap();
        // b.png is saved again before its batch is stored: the watcher gives it the new mtime and clears its hash.
        conn.execute(
            "UPDATE assets SET mtime = mtime + 1, hash = NULL WHERE rel_path = 'b.png'",
            [],
        )
        .unwrap();

        cache::track(&conn).unwrap();
        let started = cache::version(&conn).unwrap();
        let db = Mutex::new(conn);
        hash_and_store(&db, &todo, started).unwrap();
        let left = unhashed(&db.into_inner().unwrap()).unwrap();
        assert_eq!(left.len(), 1);
        assert!(left[0].3.ends_with("b.png"));
    }

    #[test]
    fn only_real_identical_copies_are_trashable() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        fs::create_dir(r.join("sub")).unwrap();
        fs::write(r.join("a.png"), "same").unwrap();
        fs::write(r.join("b.png"), "same").unwrap();
        fs::write(r.join("c.png"), "diff").unwrap();
        let (a, b) = (r.join("a.png"), r.join("b.png"));
        let keep = (1, a.as_path());

        // The kept file in the list is left out; a real copy can go.
        assert_eq!(
            trashable(keep, &[(1, a.clone()), (2, b.clone())]),
            Ok((vec![2], hash_file(&a).unwrap()))
        );
        // A copy that changed since the check.
        assert!(trashable(keep, &[(2, b.clone()), (3, r.join("c.png"))]).is_err());
        // The kept file, or a copy, reached by a second path: trashing "the copy" would delete the only file.
        assert!(trashable(keep, &[(2, r.join("sub/../a.png"))]).is_err());
        assert!(trashable(keep, &[(2, b.clone()), (3, b.clone())]).is_err());
        assert!(trashable(keep, &[(2, b), (3, r.join("sub/../b.png"))]).is_err());
        // A hard link has a path of its own, but it's the one file.
        fs::hard_link(&a, r.join("link.png")).unwrap();
        assert!(trashable(keep, &[(2, r.join("link.png"))]).is_err());
    }
}
