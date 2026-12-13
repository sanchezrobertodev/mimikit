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

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Matches,
    Changed,
    Missing,
    Unavailable,
}

#[derive(Serialize)]
pub struct Comparison {
    source: Status,
    destination: Status,
}

/// A missing or unreadable volume is not evidence that an individual file was deleted.
fn compare_file(base: &Path, rel: &Path, digest: &str) -> Status {
    use std::path::Component;
    if !base.is_absolute()
        || !base.is_dir()
        || rel.file_name().is_none()
        || rel.components().any(|c| !matches!(c, Component::Normal(_)))
    {
        return Status::Unavailable;
    }
    let mut path = base.to_owned();
    for part in rel.components() {
        path.push(part);
        match std::fs::symlink_metadata(&path) {
            Ok(m) if m.is_symlink() => return Status::Unavailable,
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Status::Missing,
            Err(_) => return Status::Unavailable,
        }
    }
    let (Ok(base), Ok(path)) = (base.canonicalize(), path.canonicalize()) else {
        return Status::Unavailable;
    };
    if !path.starts_with(&base) || !path.is_file() {
        return Status::Unavailable;
    }
    match crate::dupes::hash_file(&path) {
        Ok(value) if value == digest => Status::Matches,
        Ok(_) => Status::Changed,
        Err(_) => Status::Unavailable,
    }
}

/// Accept only a project + receipt ID from the UI. Resolve a live source
/// through its nullable link so a recycled source ID is never followed.
pub fn compare(db: &std::sync::Mutex<Connection>, project: i64, receipt: i64) -> Result<Comparison> {
    let (dest, rel, digest, root, source) = db.lock().unwrap().query_row(
        "SELECT p.path,e.relative_path,e.fingerprint,r.path,coalesce(a.missing_path,a.rel_path) FROM projects p
        JOIN export_receipts e ON e.destination=p.path
        LEFT JOIN assets a ON a.id=e.asset_id LEFT JOIN roots r ON r.id=a.root_id
        WHERE p.id=?1 AND e.id=?2",
        params![project, receipt],
        |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, String>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
            ))
        },
    )?;
    let source = match (root, source) {
        (Some(root), Some(rel)) => compare_file(Path::new(&root), Path::new(&rel), &digest),
        _ => Status::Unavailable,
    };
    let destination = compare_file(Path::new(&dest), Path::new(&rel), &digest);
    Ok(Comparison { source, destination })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{dupes, receipts, scan};
    use std::fs;

    #[test]
    fn comparison_distinguishes_local_edits_from_updated_sources_without_writes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("library");
        let dest = dir.path().join("project");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&dest).unwrap();
        let rel = Path::new("a.png");
        for folder in [&root, &dest] {
            fs::write(folder.join(rel), "same").unwrap();
        }
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
            .unwrap();
        scan::tests::scan(&mut conn, 1, &root);
        let project = register(&conn, dest.to_str().unwrap()).unwrap();
        let hash = dupes::hash_file(&root.join(rel)).unwrap();
        receipts::record(&conn, 1, root.join(rel).to_str().unwrap(), &dest, rel, &hash).unwrap();
        let db = std::sync::Mutex::new(conn);
        let check = || compare(&db, project, 1).unwrap();
        assert_eq!(check().destination, Status::Matches);
        fs::write(dest.join(rel), "local").unwrap();
        assert_eq!(check().source, Status::Matches);
        assert_eq!(check().destination, Status::Changed);
        fs::write(root.join(rel), "new").unwrap();
        assert_eq!(check().source, Status::Changed);
        fs::rename(root.join(rel), dir.path().join("moved.png")).unwrap();
        assert_eq!(check().source, Status::Missing);
        // An empty root is treated as a potentially offline volume.
        fs::write(root.join("other.txt"), "still online").unwrap();
        scan::tests::scan(&mut db.lock().unwrap(), 1, &root);
        assert!(db::asset(&db.lock().unwrap(), 1).is_err());
        assert_eq!(check().source, Status::Missing);
        fs::rename(&root, dir.path().join("offline")).unwrap();
        assert_eq!(check().source, Status::Unavailable);
        db.lock().unwrap().execute("DELETE FROM assets", []).unwrap();
        assert_eq!(check().source, Status::Unavailable);
        assert!(compare(&db, project + 1, 1).is_err());
        assert_eq!(
            compare_file(&dest, Path::new("../library/moved.png"), &hash),
            Status::Unavailable
        );
        assert_eq!(fs::read_to_string(dest.join(rel)).unwrap(), "local");
        fs::rename(&dest, dir.path().join("moved")).unwrap();
        assert_eq!(check().destination, Status::Unavailable);
    }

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
