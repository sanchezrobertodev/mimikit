//! User-selected destinations are separate from library roots. Never crawl them.
use crate::{db, err};
use notify_debouncer_full::file_id::get_file_id;
use rusqlite::{Connection, Result, params};
use serde::Serialize;
use std::path::Path;

pub const SCHEMA: &str = "
CREATE TABLE projects(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE
);";

#[derive(Serialize)]
pub struct Project {
    id: i64,
    path: String,
}

pub fn list(conn: &Connection) -> Result<Vec<Project>> {
    conn.prepare("SELECT id,path FROM projects ORDER BY path COLLATE NOCASE")?
        .query_map([], |r| {
            Ok(Project {
                id: r.get(0)?,
                path: r.get(1)?,
            })
        })?
        .collect()
}

pub fn register(conn: &Connection, path: &str) -> std::result::Result<i64, String> {
    let dir = Path::new(path);
    if !dir.is_absolute() || !dir.is_dir() {
        return Err("Choose an existing project directory.".into());
    }
    let identity = get_file_id(dir).map_err(err)?;
    for project in list(conn).map_err(err)? {
        if project.path == path || get_file_id(&project.path).is_ok_and(|id| id == identity) {
            return Ok(project.id);
        }
    }
    conn.execute("INSERT INTO projects(path) VALUES (?1)", [path])
        .map_err(err)?;
    Ok(conn.last_insert_rowid())
}

pub fn forget(conn: &Connection, id: i64) -> Result<()> {
    conn.execute("DELETE FROM projects WHERE id=?1", [id])?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    id: i64,
    source_id: i64,
    source_path: String,
    relative_path: String,
    fingerprint: String,
    copied_at: i64,
}

/// Show only exports targeted to this exact saved destination, including
/// nested output paths. Source deletion does not erase historical receipts.
pub fn history(conn: &Connection, id: i64, before: Option<i64>) -> Result<Vec<Receipt>> {
    conn.prepare(
        "SELECT e.id,e.source_id,e.source_path,e.relative_path,e.fingerprint,e.copied_at
        FROM projects p JOIN export_receipts e ON e.destination=p.path
        WHERE p.id=?1 AND e.id < coalesce(?2,9223372036854775807) ORDER BY e.id DESC LIMIT 50",
    )?
    .query_map(params![id, before], |r| {
        Ok(Receipt {
            id: r.get(0)?,
            source_id: r.get(1)?,
            source_path: r.get(2)?,
            relative_path: r.get(3)?,
            fingerprint: r.get(4)?,
            copied_at: r.get(5)?,
        })
    })?
    .collect()
}

/// Guard duplicate cleanup even if a project is also inside a library root.
/// Check the actual ancestor identities too, for junctions and mapped drives.
pub fn protected(conn: &Connection, copies: &[db::Asset]) -> Result<bool> {
    let projects = list(conn)?;
    if projects.is_empty() {
        return Ok(false);
    }
    let identities: Vec<_> = projects.iter().filter_map(|p| get_file_id(&p.path).ok()).collect();
    for copy in copies {
        let path = Path::new(&copy.path);
        if projects.iter().any(|p| path.starts_with(&p.path)) {
            return Ok(true);
        }
        let Ok(resolved) = path.canonicalize() else {
            return Ok(true);
        };
        for dir in resolved.ancestors().skip(1) {
            if get_file_id(dir).is_ok_and(|id| identities.contains(&id)) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dupes, receipts, scan};
    use std::fs;

    #[test]
    fn independent_destinations_retain_history_and_never_scan_or_delete_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut conn = db::open_memory();
        let mut ids = vec![];
        for folder in ["One", "Two"] {
            let dest = dir.path().join(folder);
            fs::create_dir(&dest).unwrap();
            let id = register(&conn, dest.to_str().unwrap()).unwrap();
            assert_eq!(id, register(&conn, dest.join(".").to_str().unwrap()).unwrap());
            ids.push(id);
            for n in 0..51 {
                receipts::record(
                    &conn,
                    17,
                    "source.png",
                    &dest,
                    Path::new("art/icon.png"),
                    &n.to_string(),
                )
                .unwrap();
            }
        }
        assert!(db::roots(&conn).unwrap().is_empty());
        assert_eq!(list(&conn).unwrap().len(), 2);
        assert!(register(&conn, "relative").is_err());
        let first = history(&conn, ids[0], None).unwrap();
        assert_eq!(first.len(), 50);
        assert_eq!(first[0].fingerprint, "50");
        assert_eq!(history(&conn, ids[0], Some(first[49].id)).unwrap().len(), 1);
        assert_eq!(history(&conn, ids[1], None).unwrap()[0].source_id, 17);
        let root = dir.path();
        fs::create_dir(root.join("One/art")).unwrap();
        fs::write(root.join("One/art/icon.png"), "edited").unwrap();
        fs::write(root.join("original.png"), "edited").unwrap();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, root);
        let files = db::assets(&conn, None).unwrap();
        let keep = files.iter().find(|a| a.name == "original.png").unwrap();
        let copy = files.iter().find(|a| a.name == "icon.png").unwrap();
        assert!(!protected(&conn, std::slice::from_ref(keep)).unwrap());
        let error = dupes::consolidate(&mut conn, keep, std::slice::from_ref(copy), "", |_| {
            panic!("project file trashed")
        })
        .unwrap_err();
        assert!(error.contains("project"));
        forget(&conn, ids[0]).unwrap();
        assert_eq!(fs::read_to_string(&copy.path).unwrap(), "edited");
        let again = register(&conn, root.join("One").to_str().unwrap()).unwrap();
        assert_eq!(history(&conn, again, None).unwrap()[0].id, first[0].id);
        fs::rename(root.join("One"), root.join("Moved")).unwrap();
        assert_eq!(history(&conn, again, None).unwrap()[0].id, first[0].id);
    }
}
