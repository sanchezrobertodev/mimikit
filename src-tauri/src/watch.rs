//! Live folder watching: debounced file events are applied to the index and announced to the UI.

use std::path::PathBuf;
use std::time::Duration;

use notify_debouncer_full::DebouncedEvent;
use notify_debouncer_full::notify::event::{EventKind, ModifyKind, RenameMode};
use notify_debouncer_full::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, RecommendedCache, new_debouncer};
use rusqlite::Result as SqlResult;
use tauri::{AppHandle, Manager};

use crate::AppState;
use crate::{
    db::Root,
    scan::{self, Change},
};

pub type Watcher = Debouncer<RecommendedWatcher, RecommendedCache>;

fn observe(
    root: &std::path::Path,
    kind: &EventKind,
    paths: &[PathBuf],
    emit: &mut impl FnMut(Change) -> SqlResult<()>,
) -> SqlResult<()> {
    match (kind, paths) {
        (EventKind::Modify(ModifyKind::Name(RenameMode::Both)), [from, to]) => {
            scan::observe(root, Some(from), to, emit)
        }
        (EventKind::Access(_), _) => Ok(()),
        _ => paths.iter().try_for_each(|p| scan::observe(root, None, p, emit)),
    }
}

#[cfg(test)]
pub fn apply(
    conn: &rusqlite::Connection,
    id: i64,
    root: &std::path::Path,
    kind: &EventKind,
    paths: &[PathBuf],
) -> SqlResult<Vec<i64>> {
    let mut ids = vec![];
    observe(root, kind, paths, &mut |mut c| {
        c.lookup(conn, id)?;
        c.verify(root);
        c.apply(conn, id, &mut ids)
    })?;
    Ok(ids)
}

pub fn process(app: &AppHandle, root: &Root, events: Vec<DebouncedEvent>) -> SqlResult<Vec<i64>> {
    let state = app.state::<AppState>();
    let path = std::path::Path::new(&root.path);
    let mut touched = Vec::new();
    let mut batch = Vec::new();
    let mut flush = |batch: &mut Vec<Change>| -> SqlResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        {
            let conn = state.db.lock().unwrap();
            for item in batch.iter_mut() {
                item.lookup(&conn, root.id)?;
            }
        }
        for item in batch.iter_mut() {
            item.verify(path);
        }
        let mut conn = state.db.lock().unwrap();
        let tx = conn.transaction()?;
        if crate::db::root(&tx, root.id)?.path != root.path {
            return Ok(());
        }
        let start = touched.len();
        for item in batch.drain(..) {
            item.apply(&tx, root.id, &mut touched)?;
        }
        tx.commit()?;
        crate::emit_delta(app, &conn, &touched[start..]);
        Ok(())
    };
    for event in events {
        observe(path, &event.kind, &event.paths, &mut |item| {
            batch.push(item);
            if batch.len() >= 128 {
                flush(&mut batch)?;
            }
            Ok(())
        })?;
    }
    flush(&mut batch)?;
    if !touched.is_empty() {
        crate::audio::fill_audio(
            &state.db,
            root.id,
            path,
            &[],
            Some(&touched),
            &std::sync::atomic::AtomicBool::new(false),
            |conn, ids| crate::emit_delta(app, conn, ids),
        )?;
    }
    Ok(touched)
}

pub fn start(app: AppHandle, root_id: i64, root: PathBuf) -> Result<Watcher, String> {
    let handler_root = root.clone();
    let mut debouncer = new_debouncer(Duration::from_millis(400), None, move |res: DebounceEventResult| {
        let (rescan, events) = match res {
            Ok(mut events) => {
                let scan = events.iter().any(|e| e.need_rescan());
                events.retain(|e| !matches!(e.kind, EventKind::Access(_)));
                (scan, events)
            }
            Err(_) => (true, vec![]),
        };
        if !rescan && events.is_empty() {
            return;
        }
        let state = app.state::<AppState>();
        let conn = state.db.lock().unwrap();
        // Ignore callbacks from watchers replaced during removal or relinking.
        if let Ok(root) = crate::db::root(&conn, root_id)
            && std::path::Path::new(&root.path) == handler_root
        {
            crate::background::enqueue(&app, root, false, rescan, events);
        }
    })
    .map_err(|e| e.to_string())?;
    debouncer
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    Ok(debouncer)
}
