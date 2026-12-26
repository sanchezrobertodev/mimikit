//! Copies of the library database: backups the user saves, one automatic backup a day, and restoring from either.
//! Restoring is staged and applied on the next launch, before anything else opens the database.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, MAIN_DB, OpenFlags, backup::Progress};

/// Automatic backups kept, newest first. Copies saved before a restore aren't counted or pruned.
const KEEP: usize = 5;
const AUTO: &str = "auto-";

fn read_only(path: &Path) -> Result<Connection, String> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| format!("Couldn't open {}: {e}", path.display()))
}

/// Local date and time as `2026-11-02-153012`, which sorts by age.
fn stamp(conn: &Connection) -> Result<String, String> {
    conn.query_row("SELECT strftime('%Y-%m-%d-%H%M%S', 'now', 'localtime')", [], |r| {
        r.get(0)
    })
    .map_err(|e| e.to_string())
}

/// A consistent copy of `conn`'s database at `dest`, which must not exist yet (SQLite refuses to overwrite it). A copy
/// that fails partway is removed, so no half-written file looks like a backup.
fn vacuum_into(conn: &Connection, dest: &Path) -> Result<(), String> {
    let existed = dest.exists();
    conn.execute("VACUUM INTO ?1", [dest.to_string_lossy()])
        .map(|_| ())
        .map_err(|e| {
            if !existed {
                let _ = std::fs::remove_file(dest);
            }
            format!("Couldn't write {}: {e}", dest.display())
        })
}

/// Checks `path` is an intact library, then opens it the way the app does at launch and reads it, so a file that
/// passes can't stop the app from starting. Brings its schema up to date, so only use it on a copy.
fn check_library(path: &Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE).map_err(|e| e.to_string())?;
    let ok = conn
        .query_row("PRAGMA quick_check", [], |r| r.get::<_, String>(0))
        .is_ok_and(|r| r == "ok");
    // Before opening it like the app does, which would create any missing table (an empty file would pass).
    let tables: i64 = conn
        .query_row(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('roots', 'assets', 'asset_tags')",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    if !ok || tables != 3 {
        return Err("it isn't a Mimikit library, or it's damaged".into());
    }
    drop(conn);
    let conn = crate::db::open_library(path, None)?;
    crate::db::validate(&conn).map_err(crate::err)?;
    crate::db::assets(&conn, None).map_err(|e| e.to_string())?;
    Ok(())
}

/// Kept separately from the five rolling backups. A failed backup aborts the upgrade.
pub fn before_upgrade(conn: &Connection, dir: &Path) -> Result<(), String> {
    let dest = crate::free_path(dir, &format!("before-upgrade-{}.db", stamp(conn)?));
    vacuum_into(conn, &dest)
}

/// Reserve a unique destination. SQLite accepts an empty file for VACUUM INTO.
/// Only publish the recovery path after the saved library passes restore checks.
pub fn before_cleanup(db: &Path, dir: &Path) -> Result<PathBuf, String> {
    let conn = read_only(db)?;
    let dest = crate::free_path(dir, &format!("before-cleanup-{}.db", stamp(&conn)?));
    std::fs::File::create_new(&dest).map_err(crate::err)?;
    let verify = || {
        vacuum_into(&conn, &dest)?;
        check_library(&dest)?;
        let copy = read_only(&dest)?;
        if copy
            .prepare("PRAGMA foreign_key_check")
            .map_err(crate::err)?
            .exists([])
            .map_err(crate::err)?
        {
            return Err("Backup failed its integrity check".into());
        }
        Ok(())
    };
    if let Err(error) = verify() {
        let _ = std::fs::remove_file(&dest);
        return Err(error);
    }
    Ok(dest)
}

/// Saves a copy of the library at `db` into `dir`, next to anything already there. Returns the new file.
pub fn backup_to(db: &Path, dir: &Path) -> Result<PathBuf, String> {
    let conn = read_only(db)?;
    let dest = crate::free_path(dir, &format!("Mimikit backup {}.db", stamp(&conn)?));
    vacuum_into(&conn, &dest)?;
    Ok(dest)
}

/// The day's automatic backup, if there isn't one yet, then prunes all but the newest `KEEP`.
pub fn auto(db: &Path, dir: &Path) -> Result<(), String> {
    let conn = read_only(db)?;
    let now = stamp(&conn)?;
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .map_err(|e| e.to_string())?
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| n.starts_with(AUTO) && n.ends_with(".db"))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    if !names.first().is_some_and(|n| n[AUTO.len()..].starts_with(&now[..10])) {
        let name = format!("{AUTO}{now}.db");
        vacuum_into(&conn, &dir.join(&name))?;
        names.insert(0, name);
    }
    for old in names.iter().skip(KEEP) {
        let _ = std::fs::remove_file(dir.join(old));
    }
    Ok(())
}

/// Checks `src` is a Mimikit library and copies it to `pending`, to replace the library on the next launch.
/// `src` is only read.
pub fn stage(src: &Path, pending: &Path) -> Result<(), String> {
    let refused = || "That file isn't a Mimikit backup, or it's damaged.".to_string();
    let conn = read_only(src).map_err(|_| refused())?;
    crate::db::schema_version(&conn)?;
    // Fails on a file that isn't SQLite at all, so it gets this message rather than a copy error.
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |r| r.get::<_, i64>(0))
        .map_err(|_| refused())?;
    // Copied and checked under another name: a file at `pending` is always a complete library the app can open.
    let part = pending.with_extension("part");
    let _ = std::fs::remove_file(&part);
    let staged = vacuum_into(&conn, &part)
        .and_then(|()| check_library(&part).map_err(|_| refused()))
        .and_then(|()| std::fs::rename(&part, pending).map_err(|e| e.to_string()));
    if staged.is_err() {
        let _ = std::fs::remove_file(&part);
    }
    staged
}

/// Replaces the library at `db` with a staged backup, after saving the current one into `dir`. Returns whether there
/// was one. The staged copy is removed either way, so a backup that can't be applied isn't retried on every launch.
pub fn apply_pending(db: &Path, pending: &Path, dir: &Path) -> Result<bool, String> {
    if !pending.exists() {
        return Ok(false);
    }
    // Never replace a newer live library, even with a valid older staged backup.
    if db.exists() {
        crate::db::schema_version(&read_only(db)?)?;
    }
    let result = (|| {
        check_library(pending)
            .map_err(|e| format!("Couldn't restore the backup: {e}. Your library wasn't changed."))?;
        let mut conn = Connection::open(db).map_err(|e| e.to_string())?;
        vacuum_into(&conn, &dir.join(format!("before-restore-{}.db", stamp(&conn)?)))?;
        conn.restore(MAIN_DB, pending, None::<fn(Progress)>)
            .map_err(|e| format!("Couldn't restore the backup: {e}. Your library wasn't changed."))
    })();
    let _ = std::fs::remove_file(pending);
    result.map(|()| true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;

    fn library(path: &Path, folder: &str) {
        let conn = db::open(path).unwrap();
        conn.execute("INSERT INTO roots (path) VALUES (?1)", [folder]).unwrap();
    }

    fn folders(path: &Path) -> Vec<String> {
        let conn = Connection::open(path).unwrap();
        let mut stmt = conn.prepare("SELECT path FROM roots").unwrap();
        stmt.query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect()
    }

    #[test]
    fn legacy_upgrade_backs_up_once_and_restores_from_an_unmodified_source() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("library.db");
        let backups = dir.path().join("backups");
        std::fs::create_dir(&backups).unwrap();
        // Unversioned library with the original fields and a manual collection.
        let legacy = Connection::open(&live).unwrap();
        legacy.execute_batch("
            CREATE TABLE roots(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
            CREATE TABLE assets(id INTEGER PRIMARY KEY, root_id INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
                rel_path TEXT NOT NULL, name TEXT NOT NULL, ext TEXT NOT NULL, kind TEXT NOT NULL, size INTEGER NOT NULL,
                mtime INTEGER NOT NULL, width INTEGER, height INTEGER, hash TEXT, favorite INTEGER NOT NULL DEFAULT 0,
                seen INTEGER NOT NULL DEFAULT 0, UNIQUE(root_id, rel_path));
            CREATE TABLE asset_tags(asset_id INTEGER REFERENCES assets(id) ON DELETE CASCADE, tag TEXT, PRIMARY KEY(asset_id, tag));
            INSERT INTO roots VALUES (1, 'sprites');
            INSERT INTO assets (id,root_id,rel_path,name,ext,kind,size,mtime,favorite) VALUES (5,1,'A.png','A.png','png','image',16,2,1);
            INSERT INTO asset_tags VALUES(5, 'player');
            CREATE TABLE collections(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
            CREATE TABLE collection_assets(collection_id INTEGER REFERENCES collections(id) ON DELETE CASCADE,
                asset_id INTEGER REFERENCES assets(id) ON DELETE CASCADE, PRIMARY KEY(collection_id, asset_id));
            INSERT INTO collections VALUES(1, 'Loot');
            INSERT INTO collection_assets VALUES(1, 5);
        ").unwrap();
        drop(legacy);
        assert!(db::open_library(&live, Some(&dir.path().join("missing"))).is_err());
        assert_eq!(db::schema_version(&read_only(&live).unwrap()).unwrap(), 0);
        for _ in 0..2 {
            let conn = db::open_library(&live, Some(&backups)).unwrap();
            let a = db::asset(&conn, 5).unwrap();
            assert!(a.favorite);
            assert_eq!(a.tags, ["player"]);
            assert_eq!(db::collections(&conn).unwrap()[0].asset_ids, [5]);
            assert!(db::schema_version(&conn).unwrap() > 0);
        }
        let mut entries = std::fs::read_dir(&backups).unwrap();
        let saved = entries.next().unwrap().unwrap().path();
        assert!(entries.next().is_none());
        let pending = dir.path().join("restore.db");
        stage(&saved, &pending).unwrap();
        assert_eq!(db::schema_version(&read_only(&saved).unwrap()).unwrap(), 0);
        assert!(apply_pending(&live, &pending, &backups).unwrap());
        assert_eq!(db::asset(&db::open(&live).unwrap(), 5).unwrap().tags, ["player"]);
    }

    #[test]
    fn new_and_future_libraries_are_never_migrated_as_legacy() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("live.db");
        let pending = dir.path().join("restore.db");
        let conn = db::open_library(&live, Some(&dir.path().join("missing"))).unwrap();
        conn.pragma_update(None, "user_version", 9999).unwrap();
        drop(conn);
        assert!(db::open_library(&live, Some(dir.path())).is_err());
        assert!(stage(&live, &pending).is_err());
        library(&pending, "older");
        assert!(apply_pending(&live, &pending, dir.path()).is_err());
        assert!(db::schema_version(&read_only(&live).unwrap()).is_err());
    }

    #[test]
    fn restores_a_backup_and_keeps_the_library_it_replaced() {
        let dir = tempfile::tempdir().unwrap();
        let (live, backups) = (dir.path().join("asset-den.db"), dir.path().join("backups"));
        std::fs::create_dir_all(&backups).unwrap();
        library(&live, "C:/old");
        let saved = backup_to(&live, dir.path()).unwrap();
        // A second backup in the same second gets its own name instead of failing.
        assert_ne!(backup_to(&live, dir.path()).unwrap(), saved);

        Connection::open(&live)
            .unwrap()
            .execute("UPDATE roots SET path = 'C:/new'", [])
            .unwrap();
        let pending = dir.path().join("restore.db");
        stage(&saved, &pending).unwrap();
        assert!(apply_pending(&live, &pending, &backups).unwrap());
        assert_eq!(folders(&live), ["C:/old"]);
        assert!(!pending.exists());
        let before: Vec<_> = std::fs::read_dir(&backups)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert_eq!(before.len(), 1);
        assert_eq!(folders(&before[0]), ["C:/new"]);
        assert!(!apply_pending(&live, &pending, &backups).unwrap());
    }

    #[test]
    fn refuses_files_that_arent_libraries() {
        let dir = tempfile::tempdir().unwrap();
        let pending = dir.path().join("restore.db");
        let text = dir.path().join("notes.db");
        std::fs::write(&text, "not a database").unwrap();
        assert!(stage(&text, &pending).is_err());
        let other = dir.path().join("other.db");
        Connection::open(&other)
            .unwrap()
            .execute("CREATE TABLE t (x)", [])
            .unwrap();
        assert!(stage(&other, &pending).is_err());
        // The right table names with the wrong columns would stop the app from starting.
        let wrong = dir.path().join("wrong.db");
        Connection::open(&wrong)
            .unwrap()
            .execute_batch("CREATE TABLE roots (x); CREATE TABLE assets (x); CREATE TABLE asset_tags (x);")
            .unwrap();
        assert!(stage(&wrong, &pending).is_err());
        assert!(!pending.exists());
        assert!(!pending.with_extension("part").exists());
    }

    #[test]
    fn launch_skips_a_staged_file_that_isnt_a_library() {
        let dir = tempfile::tempdir().unwrap();
        let (live, pending) = (dir.path().join("asset-den.db"), dir.path().join("restore.db"));
        library(&live, "C:/assets");
        // What a copy that failed partway could leave behind.
        std::fs::write(&pending, "").unwrap();
        assert!(apply_pending(&live, &pending, dir.path()).is_err());
        assert_eq!(folders(&live), ["C:/assets"]);
        assert!(!pending.exists());
    }

    #[test]
    fn automatic_backups_run_once_a_day_and_keep_the_newest() {
        let dir = tempfile::tempdir().unwrap();
        let live = dir.path().join("asset-den.db");
        let backups = dir.path().join("backups");
        std::fs::create_dir_all(&backups).unwrap();
        library(&live, "C:/assets");
        for day in 1..=6 {
            std::fs::write(backups.join(format!("auto-2000-01-0{day}-120000.db")), "").unwrap();
        }
        std::fs::write(backups.join("before-restore-2000-01-01-120000.db"), "").unwrap();
        auto(&live, &backups).unwrap();
        auto(&live, &backups).unwrap();
        let mut names: Vec<_> = std::fs::read_dir(&backups)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP + 1, "{names:?}");
        assert!(names.contains(&"before-restore-2000-01-01-120000.db".to_string()));
        assert!(!names.contains(&"auto-2000-01-02-120000.db".to_string()));
        let today = names
            .iter()
            .find(|n| !n.starts_with("auto-2000") && n.starts_with(AUTO))
            .unwrap();
        assert_eq!(folders(&backups.join(today)), ["C:/assets"]);
    }
}
