//! A bounded, read-only view of the last saved library. Only IDs determine ordering.
//! Re-read the rows from this connection, even after restoring a different backup.
use crate::{AppState, AssetList, db, timings};
use rusqlite::Connection;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::atomic::Ordering;
use tauri::State;

const PAGE: usize = 96;
const LARGE: i64 = 10_000;

// Only an opt-in session needs an identity. Restoring even an older copy of
// this library must invalidate the WebView's cursor before IDs can be reused.
pub(crate) fn invalidate_workspace(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM settings WHERE key='workspace_id'", [])?;
    Ok(())
}

fn identity(conn: &Connection) -> rusqlite::Result<String> {
    conn.execute(
        "INSERT OR IGNORE INTO settings(key,value) VALUES ('workspace_id', lower(hex(randomblob(16))))",
        [],
    )?;
    conn.query_row("SELECT value FROM settings WHERE key='workspace_id'", [], |row| {
        row.get(0)
    })
}

#[tauri::command(async)]
pub(crate) fn workspace_id(state: State<'_, AppState>) -> Result<String, String> {
    crate::with_db(&state, identity)
}

#[derive(Serialize)]
pub(crate) struct StartupPage {
    list: AssetList,
    counts: HashMap<i64, i64>,
    thumbnails: HashMap<i64, String>,
}

fn read(conn: &Connection, seq: u64, hints: &[i64]) -> rusqlite::Result<Option<StartupPage>> {
    // Small libraries take the ordinary path. Count using the compact indexes
    // on root_id and missing rows, without reading asset metadata or probing paths.
    let total: i64 = conn.query_row("SELECT count(*) FROM assets", [], |r| r.get(0))?;
    if total < LARGE {
        return Ok(None);
    }
    let counts: HashMap<i64, i64> = conn
        .prepare(
            "SELECT r.id, (SELECT count(*) FROM assets WHERE root_id=r.id)
                    - (SELECT count(*) FROM assets WHERE root_id=r.id AND missing_path IS NOT NULL)
         FROM roots r",
        )?
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .collect::<rusqlite::Result<_>>()?;
    if counts.values().sum::<i64>() < LARGE {
        return Ok(None);
    }
    let mut rows = if hints.len() == PAGE {
        db::assets(conn, Some(hints))?
    } else {
        vec![]
    };
    if rows.len() == PAGE {
        let order: HashMap<_, _> = hints.iter().enumerate().map(|(i, &id)| (id, i)).collect();
        rows.sort_unstable_by_key(|a| order[&a.id]);
    } else {
        // Missing, stale, or duplicated IDs. Never render a broken cached page.
        let ids = conn
            .prepare("SELECT id FROM available_assets ORDER BY id LIMIT ?1")?
            .query_map([PAGE as i64], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<i64>>>()?;
        rows = db::assets(conn, Some(&ids))?;
    }
    Ok(Some(StartupPage {
        list: AssetList { seq, rows },
        counts,
        thumbnails: HashMap::new(),
    }))
}

#[tauri::command(async)]
pub(crate) fn startup_page(state: State<'_, AppState>, hints: Vec<i64>) -> Result<Option<StartupPage>, String> {
    let mut page = timings::query(&state.db, "startup.read", |c| {
        read(c, state.seq.load(Ordering::SeqCst), &hints)
    })
    .map_err(crate::err)?;
    // Only the app-owned thumbnail cache, outside the DB lock. Never decode a
    // source or wait for a mount to serve this page.
    if let Some(ref mut p) = page {
        let _guard = state.preview_generation.read().unwrap();
        for a in &p.list.rows {
            let path = state
                .thumbs_dir
                .join(crate::thumbs::cache_name(&a.path, a.size, a.cache_stamp));
            if crate::preview_cache::cached(&state, a, &path) {
                state.storage.protect(&path);
                p.thumbnails.insert(a.id, path.to_string_lossy().into_owned());
            }
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_workspace_belongs_to_one_library_until_restore() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.db");
        let id = identity(&db::open(&path).unwrap()).unwrap();
        let reopened = db::open(&path).unwrap();
        assert_eq!(id, identity(&reopened).unwrap());
        assert_ne!(id, identity(&db::open_memory()).unwrap());
        invalidate_workspace(&reopened).unwrap();
        assert_ne!(id, identity(&reopened).unwrap());
    }

    #[test]
    fn page_uses_only_current_visible_records_and_an_authoritative_revision() {
        let c = db::open_memory();
        assert!(read(&c, 0, &[]).unwrap().is_none());
        crate::performance::fixture(&c, 50);
        let hints: Vec<_> = (1..=PAGE as i64).rev().collect();
        let before = c.total_changes();
        let p = read(&c, 17, &hints).unwrap().unwrap();
        assert_eq!(p.list.seq, 17);
        assert_eq!(p.counts[&1], 10750);
        assert_eq!(p.counts[&2], 1400);
        assert_eq!(p.list.rows.iter().map(|a| a.id).collect::<Vec<_>>(), hints);
        assert_eq!(before, c.total_changes());
        c.execute("UPDATE assets SET missing_path=rel_path WHERE id=1", [])
            .unwrap();
        for invalid in [vec![], hints, vec![4; PAGE], vec![0; PAGE + 1]] {
            let p = read(&c, 18, &invalid).unwrap().unwrap();
            assert_eq!(p.list.rows.len(), PAGE);
            assert!(p.list.rows.iter().all(|a| a.id != 1));
            assert_eq!(p.counts[&1], 10749);
        }
    }

    #[test]
    fn saved_sources_require_live_matching_metadata() {
        let c = db::open_memory();
        crate::performance::fixture(&c, 1);
        let mut a = db::asset(&c, 1).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("changed.png");
        a.path = path.to_string_lossy().into_owned();
        assert!(crate::checked_source(a.clone()).is_err());
        std::fs::write(&path, b"changed").unwrap();
        assert!(crate::checked_source(a).is_err());
    }
}
