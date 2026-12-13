//! A project's ID survives moves. Keep receipt destinations immutable, even
//! when the user explicitly reconnects the project to another folder.
use super::list;
use crate::err;
use notify_debouncer_full::file_id::get_file_id;
use rusqlite::{Connection, params};
use std::path::Path;

pub const SCHEMA: &str = "
ALTER TABLE projects ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
ALTER TABLE export_receipts ADD COLUMN project_id INTEGER REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE export_receipts ADD COLUMN project_path TEXT;
CREATE INDEX project_history ON export_receipts(project_id,id);
UPDATE export_receipts SET project_id=(SELECT id FROM projects WHERE path=destination),project_path=relative_path;
CREATE TABLE project_assets(
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    PRIMARY KEY(project_id,asset_id)
);
CREATE INDEX project_by_asset ON project_assets(asset_id);
";

pub fn register(conn: &Connection, path: &str) -> Result<i64, String> {
    let dir = Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("Choose an existing project directory.".into());
    }
    let identity = get_file_id(dir).map_err(err)?;
    for p in list(conn).map_err(err)? {
        if p.path == path || get_file_id(&p.path).is_ok_and(|id| id == identity) {
            return Ok(p.id);
        }
    }
    let tx = conn.unchecked_transaction().map_err(err)?;
    let id = tx
        .query_row(
            "INSERT INTO projects(path) VALUES (?1) ON CONFLICT(path) DO UPDATE SET active=1 RETURNING id",
            [path],
            |r| r.get::<_, i64>(0),
        )
        .map_err(err)?;
    // Attach prior exports to the selected folder, including pre-workspace receipts.
    tx.execute("UPDATE export_receipts SET project_id=?1,project_path=relative_path WHERE project_id IS NULL AND destination=?2",params![id,path]).map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

/// False requests confirmation before combining a forgotten folder's saved data.
pub fn relink(conn: &Connection, project: i64, path: &str, combine: bool) -> Result<bool, String> {
    use rusqlite::OptionalExtension;
    let dir = Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("Choose an existing project directory.".into());
    }
    let identity = get_file_id(dir).map_err(err)?;
    let projects = list(conn).map_err(err)?;
    if projects
        .iter()
        .any(|p| p.id != project && get_file_id(&p.path).is_ok_and(|id| id == identity))
    {
        return Err("That folder belongs to a different project.".into());
    }
    let tx = conn.unchecked_transaction().map_err(err)?;
    let inactive = tx
        .query_row("SELECT id FROM projects WHERE path=?1 AND active=0", [path], |r| {
            r.get::<_, i64>(0)
        })
        .optional()
        .map_err(err)?;
    if let Some(old) = inactive {
        if !combine && tx.prepare("SELECT 1 FROM project_assets WHERE project_id=?1 UNION ALL SELECT 1 FROM export_receipts WHERE project_id=?1").map_err(err)?.exists([old]).map_err(err)? {
            return Ok(false);
        }
        tx.execute(
            "INSERT OR IGNORE INTO project_assets SELECT ?1,asset_id FROM project_assets WHERE project_id=?2",
            params![project, old],
        )
        .map_err(err)?;
        tx.execute(
            "UPDATE export_receipts SET project_id=?1 WHERE project_id=?2",
            params![project, old],
        )
        .map_err(err)?;
        tx.execute("DELETE FROM projects WHERE id=?1 AND active=0", [old])
            .map_err(err)?;
    }
    if tx
        .execute(
            "UPDATE projects SET path=?2 WHERE id=?1 AND active=1",
            params![project, path],
        )
        .map_err(err)?
        != 1
    {
        return Err("This project is no longer registered.".into());
    }
    tx.commit().map_err(err)?;
    Ok(true)
}

/// Match the nearest physical project ancestor. An alias can point into a
/// project or escape it. Never use the unresolved spelling as a fallback.
pub fn binding(projects: &[super::Project], dest: &Path) -> Option<(i64, std::path::PathBuf)> {
    if projects.is_empty() {
        return None;
    }
    let actual = dest.canonicalize().ok()?;
    let roots: Vec<_> = projects
        .iter()
        .filter_map(|p| {
            let root = Path::new(&p.path).canonicalize().ok()?;
            Some((p.id, get_file_id(&root).ok(), root))
        })
        .collect();
    for ancestor in actual.ancestors() {
        let identity = get_file_id(ancestor).ok();
        if let Some((project, _, _)) = roots
            .iter()
            .find(|(_, id, root)| root == ancestor || (identity.is_some() && *id == identity))
        {
            return Some((*project, actual.strip_prefix(ancestor).ok()?.to_owned()));
        }
    }
    None
}

pub fn shortlist(conn: &Connection, project: i64, ids: &[i64], add: bool) -> Result<(), String> {
    let tx = conn.unchecked_transaction().map_err(err)?;
    if !tx
        .prepare("SELECT 1 FROM projects WHERE id=?1 AND active=1")
        .map_err(err)?
        .exists([project])
        .map_err(err)?
    {
        return Err("This project is no longer registered.".into());
    }
    let values = serde_json::json!(ids).to_string();
    if add {
        if tx
            .prepare("SELECT value FROM json_each(?1) EXCEPT SELECT id FROM available_assets")
            .map_err(err)?
            .exists([&values])
            .map_err(err)?
        {
            return Err("A selected asset is no longer available.".into());
        }
        tx.execute(
            "INSERT OR IGNORE INTO project_assets SELECT ?1,value FROM json_each(?2)",
            params![project, values],
        )
        .map_err(err)?;
    } else {
        tx.execute(
            "DELETE FROM project_assets WHERE project_id=?1 AND asset_id IN (SELECT value FROM json_each(?2))",
            params![project, values],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub asset_id: Option<i64>,
    pub path: String,
    pub missing: bool,
}

/// Shortlist and historical exports are separate inputs for credits. Never
/// join via source_id, which can be reused after deletion.
pub fn items(conn: &Connection, project: i64, exports: bool) -> rusqlite::Result<Vec<Item>> {
    let sql = if exports {
        "SELECT e.asset_id,e.project_path,a.id IS NULL FROM export_receipts e
        LEFT JOIN available_assets a ON a.id=e.asset_id
        WHERE e.id IN (SELECT max(id) FROM export_receipts WHERE project_id=?1 GROUP BY project_path)
        ORDER BY e.project_path COLLATE NOCASE"
    } else {
        "SELECT a.id,coalesce(a.missing_path,a.rel_path),a.missing_path IS NOT NULL
        FROM project_assets pa JOIN assets a ON a.id=pa.asset_id WHERE pa.project_id=?1
        ORDER BY a.rel_path COLLATE NOCASE"
    };
    conn.prepare(sql)?
        .query_map([project], |r| {
            Ok(Item {
                asset_id: r.get(0)?,
                path: r.get(1)?,
                missing: r.get(2)?,
            })
        })?
        .collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db, projects, receipts, scan};
    use std::{fs, sync::Mutex};

    #[test]
    fn receipts_follow_physical_directories_and_choose_the_nearest_project() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_memory();
        let outer = dir.path().join("Game");
        let inner = outer.join("Expansion");
        let art = inner.join("art");
        let outside = dir.path().join("outside");
        fs::create_dir_all(&art).unwrap();
        fs::create_dir(&outside).unwrap();
        let parent = register(&conn, outer.to_str().unwrap()).unwrap();
        let child = register(&conn, inner.to_str().unwrap()).unwrap();
        let alias = dir.path().join("GameAlias");
        let escape = inner.join("away");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&inner, &alias).unwrap();
            std::os::unix::fs::symlink(&outside, &escape).unwrap();
        }
        #[cfg(windows)]
        {
            // Junctions work on Windows without Developer Mode or symlink privileges.
            for (link, target) in [(&alias, &inner), (&escape, &outside)] {
                let status=std::process::Command::new("powershell.exe")
                    .args(["-NoProfile","-NonInteractive","-Command","New-Item -ItemType Junction -Path $env:FIXTURE_LINK -Target $env:FIXTURE_TARGET -ErrorAction Stop | Out-Null"])
                    .env("FIXTURE_LINK",link).env("FIXTURE_TARGET",target).status().unwrap();
                assert!(status.success());
            }
        }
        receipts::record(
            &conn,
            3,
            "hero.png",
            &alias.join("art"),
            Path::new("hero.png"),
            "digest",
        )
        .unwrap();
        receipts::record(&conn, 3, "hero.png", &escape, Path::new("hero.png"), "digest").unwrap();
        assert!(items(&conn, parent, true).unwrap().is_empty());
        let exports = items(&conn, child, true).unwrap();
        assert_eq!(exports.len(), 1);
        assert_eq!(Path::new(&exports[0].path), Path::new("art/hero.png"));
        assert_eq!(
            projects::history(&conn, child, None).unwrap()[0].destination,
            alias.join("art").to_string_lossy()
        );
    }

    #[test]
    fn inactive_history_is_combined_only_after_confirmation() {
        let dir = tempfile::tempdir().unwrap();
        let conn = db::open_memory();
        let new = dir.path().join("new");
        let original = dir.path().join("original");
        fs::create_dir(&original).unwrap();
        fs::create_dir(&new).unwrap();
        let a = register(&conn, original.to_str().unwrap()).unwrap();
        let b = register(&conn, new.to_str().unwrap()).unwrap();
        for path in [&original, &new] {
            receipts::record(&conn, 3, "image.png", path, Path::new("copy.png"), "digest").unwrap();
        }
        projects::forget(&conn, b).unwrap();
        assert!(!relink(&conn, a, new.to_str().unwrap(), false).unwrap());
        assert_eq!(projects::history(&conn, a, None).unwrap().len(), 1);
        assert!(relink(&conn, a, new.to_str().unwrap(), true).unwrap());
        assert_eq!(projects::history(&conn, a, None).unwrap().len(), 2);
        assert_eq!(register(&conn, new.to_str().unwrap()).unwrap(), a);
    }

    #[test]
    fn two_projects_keep_distinct_edits_history_and_shortlists_through_move_and_backup() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let path = base.join("library.db");
        let source = base.join("library");
        let first = base.join("Game");
        let second = base.join("Game2");
        let moved = base.join("Moved");
        let rel = Path::new("same.txt");
        for folder in [&source, &first, &second] {
            fs::create_dir_all(folder.join("art")).unwrap();
            fs::write(folder.join("art").join(rel), "original").unwrap();
        }
        let mut conn = db::open(&path).unwrap();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [source.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, &source);
        let asset = db::asset(&conn, 1).unwrap();
        let a = register(&conn, first.to_str().unwrap()).unwrap();
        let b = register(&conn, second.to_str().unwrap()).unwrap();
        let digest = blake3::hash(b"original").to_hex().to_string();
        for dir in [&first, &second] {
            receipts::record(&conn, 1, &asset.path, &dir.join("art"), rel, &digest).unwrap();
        }
        assert!(shortlist(&conn, a, &[1, 999], true).is_err());
        assert!(items(&conn, a, false).unwrap().is_empty());
        shortlist(&conn, a, &[1, 1], true).unwrap();
        assert_eq!(items(&conn, a, false).unwrap().len(), 1);
        assert!(items(&conn, b, false).unwrap().is_empty());
        assert_eq!(items(&conn, b, true).unwrap().len(), 1);
        fs::rename(&first, &moved).unwrap();
        assert!(relink(&conn, a, second.to_str().unwrap(), true).is_err());
        let accidental = register(&conn, moved.to_str().unwrap()).unwrap();
        projects::forget(&conn, accidental).unwrap();
        assert!(relink(&conn, a, moved.to_str().unwrap(), false).unwrap());
        fs::write(moved.join("art/same.txt"), "local edit").unwrap();
        let backup = crate::backup::backup_to(&path, base).unwrap();
        let restored = Mutex::new(db::open(&backup).unwrap());
        assert_eq!(
            projects::compare(&restored, a, 1).unwrap().destination,
            projects::Status::Changed
        );
        assert_eq!(
            projects::compare(&restored, b, 2).unwrap().destination,
            projects::Status::Matches
        );
        assert_eq!(fs::read_to_string(moved.join("art/same.txt")).unwrap(), "local edit");
        let conn = restored.into_inner().unwrap();
        assert_eq!(items(&conn, a, false).unwrap()[0].asset_id, Some(1));
        assert_eq!(
            projects::history(&conn, a, None).unwrap()[0].destination,
            first.join("art").display().to_string()
        );
        shortlist(&conn, a, &[1], false).unwrap();
        assert!(items(&conn, a, false).unwrap().is_empty());
        conn.execute("DELETE FROM assets", []).unwrap();
        let entries = items(&conn, a, true).unwrap();
        assert!(entries[0].missing && entries[0].asset_id.is_none());
        assert_eq!(projects::history(&conn, b, None).unwrap().len(), 1);
    }
}
