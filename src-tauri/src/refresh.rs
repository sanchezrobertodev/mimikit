//! A closed app has no reliable change history. Both automatic modes start
//! with a complete walk. Periodic checks also cover silent watcher failures.
use crate::{AppState, background, db, err};
use rusqlite::{Connection, OptionalExtension};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Mode {
    #[default]
    Smart,
    Verify,
    Manual,
}

impl Mode {
    pub fn load(conn: &Connection) -> rusqlite::Result<Self> {
        let value: Option<String> = conn
            .query_row("SELECT value FROM settings WHERE key='refresh'", [], |r| r.get(0))
            .optional()?;
        Ok(value.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default())
    }

    fn save(self, conn: &Connection) -> Result<(), String> {
        conn.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES ('refresh',?)",
            [serde_json::to_string(&self).map_err(err)?],
        )
        .map_err(err)?;
        Ok(())
    }

    pub fn interval(self) -> Option<Duration> {
        match self {
            Self::Smart => Some(Duration::from_secs(30 * 60)),
            Self::Verify => Some(Duration::from_secs(5 * 60)),
            Self::Manual => None,
        }
    }
}

#[tauri::command]
pub(crate) fn refresh_mode(state: State<'_, AppState>) -> Mode {
    state.background.lock().unwrap().mode
}

#[tauri::command(async)]
pub(crate) fn set_refresh_mode(app: AppHandle, state: State<'_, AppState>, mode: Mode) -> Result<(), String> {
    let roots = {
        let conn = state.db.lock().unwrap();
        let roots = db::roots(&conn).map_err(err)?;
        mode.save(&conn)?;
        state.background.lock().unwrap().mode = mode;
        roots
    };
    if mode == Mode::Manual {
        state.archives.manual();
        // Callbacks also check the mode. Drop outside every lock, since a
        // watcher can be waiting for the database while it shuts down.
        let old = std::mem::take(&mut *state.watchers.lock().unwrap());
        drop(old);
    } else {
        for root in roots {
            background::enqueue(&app, root, false, true, vec![]);
        }
    }
    Ok(())
}

pub fn start(app: &AppHandle, roots: Vec<db::Root>, mode: Mode) {
    for root in roots {
        if mode == Mode::Manual {
            // Local previews still need their protocol scope. No recursive
            // watch or directory walk in manual mode.
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                let _ = app.asset_protocol_scope().allow_directory(root.path, true);
            });
        } else {
            background::enqueue(app, root, false, true, vec![]);
        }
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            let handle = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                let state = handle.state::<AppState>();
                if state.background.lock().unwrap().mode == Mode::Manual {
                    return;
                }
                let roots = db::roots(&state.db.lock().unwrap());
                if let Ok(roots) = roots {
                    for root in roots {
                        if state.background.lock().unwrap().due(root.id) {
                            background::enqueue(&handle, root, false, true, vec![]);
                        }
                    }
                }
            })
            .await;
        }
    });
}

#[test]
fn preferences_survive_reopening_and_invalid_values_default_to_smart() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("library.db");
    for mode in [Mode::Smart, Mode::Verify, Mode::Manual] {
        mode.save(&db::open(&file).unwrap()).unwrap();
        assert_eq!(Mode::load(&db::open(&file).unwrap()).unwrap(), mode);
    }
    let conn = db::open(&file).unwrap();
    conn.execute("UPDATE settings SET value='broken' WHERE key='refresh'", [])
        .unwrap();
    assert_eq!(Mode::load(&conn).unwrap(), Mode::Smart);
}
