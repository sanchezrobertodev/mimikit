//! Sparse library state for folders the user has actually saved. Never write
//! marker files to an asset folder or enumerate every directory at startup.
use crate::{AppState, db, err, scan, storage};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex, time::UNIX_EPOCH};
use tauri::{AppHandle, Manager};

pub const SCHEMA: &str = "
ALTER TABLE assets ADD COLUMN first_indexed INTEGER;
INSERT INTO settings(key,value) VALUES ('library_id', lower(hex(randomblob(16))));
CREATE TABLE folder_state (
  id TEXT PRIMARY KEY NOT NULL DEFAULT (lower(hex(randomblob(16)))),
  root_id INTEGER NOT NULL REFERENCES roots(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  proof TEXT,
  pinned INTEGER,
  icon TEXT,
  icon_color TEXT,
  tint TEXT,
  UNIQUE(root_id,path)
);";

fn library_id(conn: &Connection) -> rusqlite::Result<String> {
    conn.query_row("SELECT value FROM settings WHERE key='library_id'", [], |row| {
        row.get(0)
    })
}

pub fn validate(conn: &Connection) -> rusqlite::Result<()> {
    library_id(conn)?;
    conn.prepare("SELECT id,root_id,path,proof,pinned,icon,icon_color,tint FROM folder_state LIMIT 0")?;
    Ok(())
}

// Only the explicit root-relink action authorizes replacing stored directory
// identities. Bind the same relative names when the new volume is readable.
pub fn relink(conn: &Connection, root_id: i64, path: &str) -> rusqlite::Result<()> {
    let tx = conn.unchecked_transaction()?;
    tx.execute("UPDATE roots SET path=?1 WHERE id=?2", params![path, root_id])?;
    tx.execute("UPDATE folder_state SET proof=NULL WHERE root_id=?1", [root_id])?;
    tx.commit()
}

// Called only in the same transaction as a paired watcher rename. A preexisting
// destination preference never transfers to the object occupying it now.
pub fn rename(conn: &Connection, root: i64, from: &str, to: &str) -> rusqlite::Result<bool> {
    if from.is_empty() || to.is_empty() || from == to || to.starts_with(&format!("{from}/")) {
        return Ok(false);
    }
    let moved = conn.execute(
        "UPDATE OR REPLACE folder_state SET path=?3 || substr(path,length(?2)+1)
        WHERE root_id=?1 AND (path=?2 OR substr(path,1,length(?2)+1)=?2||'/')",
        params![root, from, to],
    )?;
    Ok(moved != 0)
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Online,
    Offline,
    Missing,
    Changed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preference {
    id: String,
    root_id: i64,
    path: String,
    pinned: Option<i64>,
    icon: Option<String>,
    icon_color: Option<String>,
    tint: Option<String>,
    status: Status,
    #[serde(skip)]
    proof: Option<String>,
    #[serde(skip)]
    root: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderState {
    library_id: String,
    folders: Vec<Preference>,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Edit {
    Remember,
    Pin,
    Unpin {
        id: String,
    },
    Customize {
        icon: Option<String>,
        #[serde(rename = "iconColor")]
        icon_color: Option<String>,
        tint: Option<String>,
    },
}

fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<Preference> {
    Ok(Preference {
        id: r.get(0)?,
        root_id: r.get(1)?,
        path: r.get(2)?,
        pinned: r.get(3)?,
        icon: r.get(4)?,
        icon_color: r.get(5)?,
        tint: r.get(6)?,
        proof: r.get(7)?,
        root: r.get(8)?,
        status: Status::Online,
    })
}

const SELECT: &str = "SELECT f.id,f.root_id,f.path,f.pinned,f.icon,f.icon_color,f.tint,f.proof,r.path
    FROM folder_state f JOIN roots r ON r.id=f.root_id";

fn inspect(root: &str, relative: &str) -> Result<String, Status> {
    let mut path = Path::new(root).to_path_buf();
    storage::directory(&path).map_err(|_| Status::Offline)?;
    if !relative.is_empty() {
        for part in relative.split('/') {
            if Path::new(part).file_name() != Some(part.as_ref()) || part.contains('\0') {
                return Err(Status::Changed);
            }
            path.push(part);
            let m = path.symlink_metadata().map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    Status::Missing
                } else {
                    Status::Offline
                }
            })?;
            if storage::linked(&m) || !m.is_dir() {
                return Err(Status::Changed);
            }
        }
    }
    let m = path.symlink_metadata().map_err(|_| Status::Offline)?;
    #[cfg(windows)]
    let key = scan::file_identity(&path);
    #[cfg(unix)]
    let key = scan::file_identity(&m);
    let key = key.ok_or(Status::Offline)?;
    // Birth time, where available, further distinguishes reused inode numbers.
    let birth = m
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    Ok(format!("{key}:{birth:?}"))
}

fn read(db: &Mutex<Connection>) -> Result<FolderState, String> {
    let mut state = {
        let conn = db.lock().unwrap();
        let library_id = library_id(&conn).map_err(err)?;
        let mut stmt = conn.prepare(SELECT).map_err(err)?;
        let folders = stmt
            .query_map([], row)
            .map_err(err)?
            .collect::<rusqlite::Result<_>>()
            .map_err(err)?;
        FolderState { library_id, folders }
    };
    // Volume probes never block the catalog, other commands or the WebView.
    for f in &mut state.folders {
        match inspect(&f.root, &f.path) {
            Err(status) => f.status = status,
            Ok(proof) if f.proof.is_none() => {
                let n = db
                    .lock()
                    .unwrap()
                    .execute(
                        "UPDATE folder_state SET proof=?1 WHERE id=?2 AND path=?3 AND proof IS NULL
                     AND root_id IN (SELECT id FROM roots WHERE path=?4)",
                        params![proof, f.id, f.path, f.root],
                    )
                    .map_err(err)?;
                if n != 1 {
                    f.status = Status::Changed
                }
            }
            Ok(proof) if f.proof.as_ref() != Some(&proof) => f.status = Status::Changed,
            Ok(_) => {}
        }
    }
    Ok(state)
}

const CHANGED: &str = "Folder unavailable or changed";

fn save(db: &Mutex<Connection>, root_id: i64, path: &str, edit: Edit) -> Result<Preference, String> {
    let root = db::root(&db.lock().unwrap(), root_id).map_err(err)?;
    let unpin = matches!(edit, Edit::Unpin { .. });
    let proof = if unpin {
        None
    } else {
        Some(inspect(&root.path, path).map_err(|_| CHANGED.to_owned())?)
    };
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction().map_err(err)?;
    if db::root(&tx, root_id).map_err(err)?.path != root.path {
        return Err(CHANGED.into());
    }
    let key = params![root_id, path];
    let query = format!("{SELECT} WHERE f.root_id=?1 AND f.path=?2");
    if let Some(proof) = proof {
        if let Some(old) = tx.query_row(&query, key, row).optional().map_err(err)?
            && old.proof.as_ref().is_some_and(|p| p != &proof)
        {
            // Same name, different directory. A deliberate new save creates a
            // fresh identity without inheriting its predecessor's preferences.
            tx.execute("DELETE FROM folder_state WHERE id=?1", [old.id])
                .map_err(err)?;
        }
        tx.execute(
            "INSERT INTO folder_state(root_id,path,proof) VALUES (?1,?2,?3)
            ON CONFLICT(root_id,path) DO UPDATE SET proof=excluded.proof WHERE proof IS NULL",
            params![root_id, path, proof],
        )
        .map_err(err)?;
    }
    match edit {
        Edit::Remember => {}
        Edit::Pin => {
            tx.execute(
                "UPDATE folder_state SET pinned=(SELECT COALESCE(MAX(pinned),0)+1 FROM folder_state)
                WHERE root_id=?1 AND path=?2",
                key,
            )
            .map_err(err)?;
        }
        Edit::Unpin { id } => {
            if tx
                .execute(
                    "UPDATE folder_state SET pinned=NULL WHERE root_id=?1 AND path=?2 AND id=?3",
                    params![root_id, path, id],
                )
                .map_err(err)?
                != 1
            {
                return Err(CHANGED.into());
            }
        }
        Edit::Customize { icon, icon_color, tint } => {
            if icon
                .as_ref()
                .is_some_and(|s| s.len() > 40 || !s.bytes().all(|c| c.is_ascii_alphanumeric()))
                || [&icon_color, &tint]
                    .into_iter()
                    .flatten()
                    .any(|s| s.len() != 7 || !s.starts_with('#') || !s[1..].bytes().all(|c| c.is_ascii_hexdigit()))
            {
                return Err("Invalid folder appearance".into());
            }
            tx.execute(
                "UPDATE folder_state SET icon=?3,icon_color=?4,tint=?5 WHERE root_id=?1 AND path=?2",
                params![root_id, path, icon, icon_color, tint],
            )
            .map_err(err)?;
        }
    }
    let mut saved = tx.query_row(&query, key, row).map_err(err)?;
    if unpin {
        saved.status = Status::Offline
    }
    tx.commit().map_err(err)?;
    Ok(saved)
}

#[tauri::command]
pub async fn folder_state(app: AppHandle) -> Result<FolderState, String> {
    tauri::async_runtime::spawn_blocking(move || read(&app.state::<AppState>().db))
        .await
        .map_err(err)?
}

#[tauri::command]
pub async fn update_folder(app: AppHandle, root_id: i64, path: String, edit: Edit) -> Result<Preference, String> {
    tauri::async_runtime::spawn_blocking(move || save(&app.state::<AppState>().db, root_id, &path, edit))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn fixture() -> (tempfile::TempDir, Mutex<Connection>, std::path::PathBuf) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap().join("Pack");
        fs::create_dir_all(root.join("art/nested")).unwrap();
        fs::create_dir_all(root.join("other/nested")).unwrap();
        fs::write(root.join("art/nested/first.txt"), b"first").unwrap();
        let conn = db::open_memory();
        conn.execute("INSERT INTO roots(id,path) VALUES(1,?1)", [root.to_str().unwrap()])
            .unwrap();
        (temp, Mutex::new(conn), root)
    }

    #[test]
    fn paired_rename_keeps_a_pin_even_without_indexed_children() {
        let (_temp, db, root) = fixture();
        let old = root.join("other");
        let new = root.join("moved");
        let pin = save(&db, 1, "other/nested", Edit::Pin).unwrap();
        fs::rename(&old, &new).unwrap();
        let mut touched = vec![];
        crate::scan::rename_path(&db.lock().unwrap(), 1, &root, &old, &new, &mut touched).unwrap();
        assert!(touched.is_empty());
        let state = read(&db).unwrap();
        let moved = &state.folders[0];
        assert_eq!(moved.path, "moved/nested");
        assert_eq!(moved.status, Status::Online);
        assert_eq!(moved.id, pin.id);
        assert_eq!(moved.pinned, pin.pinned);
    }

    #[test]
    fn remembers_identity_across_confirmed_moves_and_relinks_only() {
        let (_temp, db, root) = fixture();
        let a = save(&db, 1, "art/nested", Edit::Pin).unwrap();
        let b = save(&db, 1, "other/nested", Edit::Pin).unwrap();
        assert_ne!(a.id, b.id);
        assert!(b.pinned > a.pinned);
        assert_eq!(save(&db, 1, "art/nested", Edit::Remember).unwrap().id, a.id);
        fs::rename(root.join("art"), root.join("tiles")).unwrap();
        // No guesses from basenames or matching file content.
        assert!(
            read(&db)
                .unwrap()
                .folders
                .iter()
                .any(|f| f.id == a.id && f.status == Status::Missing)
        );
        rename(&db.lock().unwrap(), 1, "art", "tiles").unwrap();
        assert!(
            read(&db)
                .unwrap()
                .folders
                .iter()
                .any(|f| f.id == a.id && f.path == "tiles/nested" && f.status == Status::Online)
        );
        let relocated = root.with_file_name("relocated");
        fs::rename(&root, &relocated).unwrap();
        assert!(read(&db).unwrap().folders.iter().all(|f| f.status == Status::Offline));
        relink(&db.lock().unwrap(), 1, relocated.to_str().unwrap()).unwrap();
        assert!(read(&db).unwrap().folders.iter().all(|f| f.status == Status::Online));
        assert_eq!(save(&db, 1, "tiles/nested", Edit::Remember).unwrap().id, a.id);
        db.lock().unwrap().execute("DELETE FROM roots", []).unwrap();
        assert!(read(&db).unwrap().folders.is_empty());
    }

    #[test]
    fn reusing_a_directory_name_cannot_inherit_a_pin_or_appearance() {
        let (_temp, db, root) = fixture();
        let old = save(&db, 1, "art", Edit::Pin).unwrap();
        save(
            &db,
            1,
            "art",
            Edit::Customize {
                icon: Some("Image".into()),
                icon_color: None,
                tint: Some("#123456".into()),
            },
        )
        .unwrap();
        fs::rename(root.join("art"), root.join("old")).unwrap();
        fs::create_dir(root.join("art")).unwrap();
        assert_eq!(read(&db).unwrap().folders[0].status, Status::Changed);
        let new = save(&db, 1, "art", Edit::Remember).unwrap();
        assert_ne!(old.id, new.id);
        assert_eq!((new.pinned, new.tint, new.icon), (None, None, None));
        assert!(save(&db, 1, "art", Edit::Unpin { id: old.id }).is_err());
        for rel in ["..", "../Pack", "/art", "art/", "./art", "other//nested"] {
            assert!(save(&db, 1, rel, Edit::Pin).is_err());
        }
        assert!(
            save(
                &db,
                1,
                "other",
                Edit::Customize {
                    icon: None,
                    icon_color: None,
                    tint: Some("url(x)".into())
                }
            )
            .is_err()
        );
        assert_eq!(read(&db).unwrap().folders.len(), 1);
    }

    #[test]
    fn backed_up_preferences_follow_the_library_and_case_sensitive_siblings_stay_distinct() {
        let (temp, db, root) = fixture();
        let first = save(&db, 1, "art", Edit::Pin).unwrap();
        // A volume that permits the sibling determines whether case distinguishes these names.
        if fs::create_dir(root.join("ART")).is_ok() {
            let second = save(&db, 1, "ART", Edit::Remember).unwrap();
            assert_ne!(first.id, second.id);
            assert_eq!(second.pinned, None);
        }
        let backup = temp.path().join("library-copy.db");
        db.lock()
            .unwrap()
            .execute("VACUUM INTO ?1", [backup.to_str().unwrap()])
            .unwrap();
        let copy = Mutex::new(db::open(&backup).unwrap());
        let saved = read(&copy).unwrap();
        assert!(
            saved
                .folders
                .iter()
                .any(|f| f.id == first.id && f.pinned == first.pinned && f.status == Status::Online)
        );
        assert_eq!(saved.library_id, read(&db).unwrap().library_id);
        assert_ne!(saved.library_id, library_id(&db::open_memory()).unwrap());
    }

    #[test]
    fn first_observation_is_not_a_modification_time_or_a_rescan_time() {
        let (_temp, db, root) = fixture();
        let scan = || scan::scan_root(&db, 1, &root, |_, _, _| {}).unwrap();
        let first = || db::assets(&db.lock().unwrap(), None).unwrap()[0].first_indexed;
        scan();
        let initial = first().unwrap();
        assert!(initial > 1_500_000_000_000);
        fs::write(root.join("art/nested/first.txt"), b"edited file").unwrap();
        scan();
        assert_eq!(first(), Some(initial));
        db.lock()
            .unwrap()
            .execute("UPDATE assets SET first_indexed=NULL", [])
            .unwrap();
        scan();
        assert_eq!(first(), None);
    }
}
