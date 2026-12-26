//! Per-library duplicate results. Track committed changes in SQLite so a
//! rollback also rolls back invalidation, including cascades and recovery.
use super::{DupGroup, SIZE_LIMIT, candidates, grouped, hash_and_store};
use crate::timings;
use rusqlite::{Connection, Result};
use std::sync::Mutex;

// Install lazily. Normal scan stamps, tags, previews and the hash pass itself
// don't change membership. A root relink or ignored hash can affect any size.
pub(super) fn track(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS duplicate_changes(size INTEGER PRIMARY KEY);
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_add AFTER INSERT ON main.assets BEGIN
           INSERT INTO duplicate_changes VALUES(NEW.size) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_delete AFTER DELETE ON main.assets BEGIN
           INSERT INTO duplicate_changes VALUES(OLD.size) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_edit
         AFTER UPDATE OF size,mtime,replacement,root_id,rel_path,missing_path ON main.assets BEGIN
           INSERT INTO duplicate_changes VALUES(OLD.size),(NEW.size) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_clear AFTER UPDATE OF hash ON main.assets
         WHEN OLD.hash IS NOT NULL AND OLD.hash IS NOT NEW.hash BEGIN
           INSERT INTO duplicate_changes VALUES(NEW.size) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_move AFTER UPDATE OF path ON main.roots BEGIN
           INSERT INTO duplicate_changes VALUES(-1) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_ignore AFTER INSERT ON main.ignored_dups BEGIN
           INSERT INTO duplicate_changes VALUES(-1) ON CONFLICT DO NOTHING;
         END;
         CREATE TEMP TRIGGER IF NOT EXISTS duplicate_unignore AFTER DELETE ON main.ignored_dups BEGIN
           INSERT INTO duplicate_changes VALUES(-1) ON CONFLICT DO NOTHING;
         END;",
    )
}

// Temporary triggers only see this connection. SQLite advances data_version
// for commits by other connections, where the affected sizes are unknown.
pub(super) fn version(conn: &Connection) -> Result<i64> {
    conn.pragma_query_value(None, "data_version", |row| row.get(0))
}

pub(super) fn changed(conn: &Connection, started: i64) -> Result<bool> {
    Ok(version(conn)? != started || dirty(conn)?)
}

fn dirty(conn: &Connection) -> Result<bool> {
    conn.prepare_cached("SELECT 1 FROM duplicate_changes LIMIT 1")?
        .exists([])
}

struct Snapshot {
    version: i64,
    groups: Vec<DupGroup>,
}

// Only the worker takes this lock, always before the database lock. A second
// caller waits for the entire pass and reuses its result, including empty sets.
#[derive(Default)]
pub struct Cache(Mutex<Option<Snapshot>>);

impl Cache {
    pub fn needs_retry(&self) -> bool {
        self.0.try_lock().is_ok_and(|saved| saved.is_none())
    }

    pub fn find(&self, db: &Mutex<Connection>) -> Result<Vec<DupGroup>> {
        self.check(db, hash_and_store)
    }

    fn check(
        &self,
        db: &Mutex<Connection>,
        hash: impl Fn(&Mutex<Connection>, &[super::Candidate], i64) -> Result<bool>,
    ) -> Result<Vec<DupGroup>> {
        let waiting = timings::start();
        let mut saved = self.0.lock().unwrap();
        waiting.finish("duplicates.queue", 1);
        loop {
            let (started, sizes) = {
                let conn = db.lock().unwrap();
                let started = version(&conn)?;
                if let Some(snapshot) = saved.as_ref() {
                    if started == snapshot.version && !dirty(&conn)? {
                        drop(conn);
                        let hit = timings::start();
                        let result = snapshot.groups.clone();
                        hit.finish("duplicates.hit", result.len());
                        return Ok(result);
                    }
                } else {
                    track(&conn)?;
                }
                // Large imports and uncertain changes are cheaper to rebuild.
                let sizes = conn
                    .prepare("SELECT size FROM duplicate_changes ORDER BY size LIMIT ?1")?
                    .query_map([SIZE_LIMIT as i64 + 1], |r| r.get(0))?
                    .collect::<Result<Vec<i64>>>()?;
                conn.execute("DELETE FROM duplicate_changes", [])?;
                (started, sizes)
            };
            // Take the old snapshot before any fallible work. On error the
            // next caller will recompute instead of reusing a stale result.
            let previous = saved
                .take()
                .filter(|s| s.version == started && sizes.len() <= SIZE_LIMIT && !sizes.contains(&-1));
            let scope = previous.as_ref().map(|_| serde_json::json!(sizes).to_string());
            let todo = timings::query(db, "duplicates.candidates", |c| candidates(c, scope.as_deref()))?;
            let hashing = timings::start();
            let complete = hash(db, &todo, started)?;
            hashing.finish("duplicates.hash", todo.len());
            let result = timings::query(db, "duplicates.groups", |c| {
                if changed(c, started)? {
                    return Ok(None);
                }
                grouped(c, scope.as_deref()).map(Some)
            })?;
            if let Some(mut groups) = result {
                if let Some(old) = previous {
                    groups.extend(old.groups.into_iter().filter(|g| sizes.binary_search(&g.size).is_err()));
                    let waste = |g: &DupGroup| i128::from(g.size) * (g.ids.len() - 1) as i128;
                    groups.sort_unstable_by(|a, b| {
                        waste(b)
                            .cmp(&waste(a))
                            .then_with(|| a.size.cmp(&b.size))
                            .then_with(|| a.hash.cmp(&b.hash))
                    });
                }
                // Edits can land while merging or sorting outside the lock.
                let snapshot = complete.then(|| Snapshot {
                    version: started,
                    groups: groups.clone(),
                });
                if changed(&db.lock().unwrap(), started)? {
                    continue;
                }
                // An unreadable file may become available without a file event.
                *saved = snapshot;
                return Ok(groups);
            }
            // A concurrent edit invalidated the work. Retry from the latest
            // library, reusing any batches already committed before the edit.
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, dupes, scan};
    use std::fs;
    use std::sync::Barrier;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn library() -> (tempfile::TempDir, Mutex<Connection>) {
        let dir = tempfile::tempdir().unwrap();
        for (name, bytes) in [
            ("a.txt", "same"),
            ("b.txt", "same"),
            ("c.txt", "longer"),
            ("d.txt", "longer"),
            ("empty.txt", ""),
            ("zero.txt", ""),
        ] {
            fs::write(dir.path().join(name), bytes).unwrap();
        }
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots VALUES(1,?1)", [dir.path().display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, dir.path());
        (dir, Mutex::new(conn))
    }

    #[test]
    fn overlapping_checks_share_a_pass_and_scan_stamps_do_not_invalidate() {
        let (dir, db) = library();
        let cache = Cache::default();
        let gate = Barrier::new(4);
        let passes = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..4 {
                scope.spawn(|| {
                    gate.wait();
                    let groups = cache
                        .check(&db, |db, todo, started| {
                            passes.fetch_add(1, Ordering::SeqCst);
                            assert_eq!(todo.len(), 4);
                            hash_and_store(db, todo, started)
                        })
                        .unwrap();
                    assert_eq!(groups.len(), 2);
                    assert_eq!(groups[0].size, 6);
                });
            }
        });
        assert_eq!(passes.load(Ordering::SeqCst), 1);
        scan::scan_root(&db, 1, dir.path(), |_, _, _| {}).unwrap();
        db.lock()
            .unwrap()
            .execute_batch("BEGIN; DELETE FROM assets; ROLLBACK;")
            .unwrap();
        assert_eq!(
            cache
                .check(&db, |_, _, _| panic!("unexpected hash pass"))
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn partial_refresh_matches_full_groups_after_edits_and_recovery() {
        let (dir, db) = library();
        let cache = Cache::default();
        let initial = cache.find(&db).unwrap();
        let check = |expected| {
            let groups = cache.find(&db).unwrap();
            assert_eq!(groups.len(), expected);
            assert_eq!(groups, dupes::groups(&db.lock().unwrap()).unwrap());
        };
        let edit = |sql| db.lock().unwrap().execute_batch(sql).unwrap();
        edit("UPDATE assets SET missing_path=rel_path,rel_path='/missing/1' WHERE name='a.txt'");
        check(1);
        edit("UPDATE assets SET rel_path=missing_path,missing_path=NULL WHERE name='a.txt'");
        check(2);
        fs::rename(dir.path().join("b.txt"), dir.path().join("moved.txt")).unwrap();
        edit("UPDATE assets SET rel_path='moved.txt',name='moved.txt' WHERE name='b.txt'");
        check(2);
        fs::write(dir.path().join("extra.txt"), "same").unwrap();
        scan::scan_root(&db, 1, dir.path(), |_, _, _| {}).unwrap();
        check(2);
        assert_eq!(cache.find(&db).unwrap()[0].ids.len(), 3);
        edit("DELETE FROM assets WHERE name='extra.txt'");
        check(2);
        dupes::set_ignored(&db.lock().unwrap(), &initial[0].hash, true).unwrap();
        check(1);
        dupes::set_ignored(&db.lock().unwrap(), &initial[0].hash, false).unwrap();
        check(2);
        fs::write(dir.path().join("a.txt"), "longer").unwrap();
        edit("UPDATE assets SET size=6,hash=NULL WHERE name='a.txt'");
        check(1);
        assert_eq!(cache.find(&db).unwrap()[0].ids.len(), 3);
        edit("DELETE FROM assets WHERE name='d.txt'");
        check(1);
        edit("DELETE FROM roots");
        check(0);
        assert!(
            cache
                .check(&db, |_, _, _| panic!("empty result must be cached"))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn another_connection_invalidates_the_snapshot() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.db");
        let db = Mutex::new(db::open(&path).unwrap());
        let cache = Cache::default();
        assert!(cache.find(&db).unwrap().is_empty());
        let other = db::open(&path).unwrap();
        other
            .execute_batch(
                "INSERT INTO roots VALUES(1, 'fixture');
             INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime,hash)
             VALUES(1,'a','a','','other',1,1,'x'),(1,'b','b','','other',1,1,'x');",
            )
            .unwrap();
        assert_eq!(cache.find(&db).unwrap()[0].ids, vec![1, 2]);
        dupes::set_ignored(&other, "x", true).unwrap();
        assert!(cache.find(&db).unwrap().is_empty());
    }

    #[test]
    fn replacement_during_hashing_retries_and_never_trusts_cached_bytes_for_trash() {
        let (dir, db) = library();
        let cache = Cache::default();
        let file = dir.path().join("a.txt");
        let passes = AtomicUsize::new(0);
        let groups = cache
            .check(&db, |db, todo, started| {
                if passes.fetch_add(1, Ordering::SeqCst) == 0 {
                    fs::write(&file, "diff").unwrap();
                    db.lock()
                        .unwrap()
                        .execute("UPDATE assets SET replacement=-1,hash=NULL WHERE name='a.txt'", [])
                        .unwrap();
                }
                hash_and_store(db, todo, started)
            })
            .unwrap();
        assert_eq!(passes.load(Ordering::SeqCst), 2);
        assert_eq!(groups.len(), 1);
        let ids = &groups[0].ids;
        let paths: Vec<_> = ids
            .iter()
            .map(|&id| {
                (
                    id,
                    std::path::PathBuf::from(db::asset(&db.lock().unwrap(), id).unwrap().path),
                )
            })
            .collect();
        fs::write(&paths[0].1, "edited").unwrap();
        assert_eq!(cache.find(&db).unwrap(), groups);
        assert!(dupes::trashable((paths[0].0, &paths[0].1), &paths[1..]).is_err());
        assert!(paths.iter().all(|(_, p)| p.exists()));
    }

    #[test]
    fn unreadable_candidates_are_retried_and_persisted_hashes_reused() {
        let (dir, db) = library();
        let cache = Cache::default();
        let file = dir.path().join("a.txt");
        fs::remove_file(&file).unwrap();
        assert_eq!(cache.find(&db).unwrap().len(), 1);
        assert!(cache.needs_retry());
        fs::write(file, "same").unwrap();
        assert_eq!(cache.find(&db).unwrap().len(), 2);
        assert!(!cache.needs_retry());
        let fresh = Cache::default();
        assert_eq!(
            fresh
                .check(&db, |_, todo, _| {
                    assert!(todo.is_empty());
                    Ok(true)
                })
                .unwrap()
                .len(),
            2
        );
    }
}
