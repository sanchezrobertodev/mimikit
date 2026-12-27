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

// Keep the outermost dirty paths. Rename pairs must still be applied in
// delivery order so moves retain IDs, tags and collection membership.
fn dirty_directory(dirs: &mut Vec<PathBuf>, dir: PathBuf) {
    if dirs.iter().any(|p| dir.starts_with(p)) {
        return;
    }
    dirs.retain(|p| !p.starts_with(&dir));
    dirs.push(dir);
}

/// False requests a complete walk on the same worker. The caller keeps
/// already committed IDs even if a later batch fails.
pub fn process(
    app: &AppHandle,
    root: &Root,
    events: Vec<DebouncedEvent>,
    touched: &mut Vec<i64>,
    stop: &std::sync::atomic::AtomicBool,
    full_walk: bool,
) -> SqlResult<bool> {
    let state = app.state::<AppState>();
    let path = std::path::Path::new(&root.path);
    if !std::fs::read_dir(path).is_ok_and(|mut entries| matches!(entries.next(), Some(Ok(_)))) {
        return Ok(false);
    }
    let mut dirs = Vec::new();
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
            item.apply(&tx, root.id, touched)?;
        }
        tx.commit()?;
        crate::emit_delta(app, &conn, &touched[start..]);
        Ok(())
    };
    for event in events {
        if stop.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(false);
        }
        if event.paths.is_empty() || event.need_rescan() || matches!(event.kind, EventKind::Any | EventKind::Other) {
            return Ok(false);
        }
        for p in &event.paths {
            if p == path || !p.starts_with(path) {
                return Ok(false);
            }
            match std::fs::symlink_metadata(p) {
                Ok(meta) if meta.is_symlink() => return Ok(false),
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Ok(false),
                _ => {}
            }
        }
        if let (EventKind::Modify(ModifyKind::Name(RenameMode::Both)), [from, to]) =
            (&event.kind, event.paths.as_slice())
        {
            if to.is_dir() {
                if let (Some(old), Some(new)) = (scan::rel_of(path, from), scan::rel_of(path, to)) {
                    batch.push(Change::Rename(old, new));
                    dirty_directory(&mut dirs, to.clone());
                } else {
                    return Ok(false);
                }
                continue;
            }
        } else {
            for dir in event
                .paths
                .iter()
                .filter(|p| p.is_dir() && scan::rel_of(path, p).is_some())
            {
                dirty_directory(&mut dirs, dir.clone());
            }
            if event.paths.iter().any(|p| p.is_dir()) {
                if event.paths.len() != 1 {
                    return Ok(false);
                }
                continue;
            }
        }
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
        crate::audio::fill_audio(&state.db, root.id, path, &[], Some(touched), stop, |conn, ids| {
            crate::emit_delta(app, conn, ids)
        })?;
    }
    if full_walk || dirs.len() > 64 {
        return Ok(false);
    }
    for dir in dirs {
        let (_, complete) = scan::reconcile(&state.db, root.id, path, &dir, stop, |conn, _, ids| {
            touched.extend_from_slice(ids);
            crate::emit_delta(app, conn, ids);
        })?;
        if !complete {
            return Ok(false);
        }
    }
    Ok(true)
}

pub fn start(app: AppHandle, root_id: i64, root: PathBuf) -> Result<Watcher, String> {
    let handler_root = root.clone();
    let mut debouncer = new_debouncer(Duration::from_millis(400), None, move |res: DebounceEventResult| {
        let (rescan, events) = match res {
            Ok(mut events) => {
                let scan = events.iter().any(|e| e.need_rescan());
                if scan {
                    events.clear();
                }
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

#[test]
fn nested_events_are_walked_once_without_merging_similar_names() {
    let mut dirs = vec![];
    for dir in ["a/b/c", "ab", "a/b", "a", "a/b", "ab/c"] {
        dirty_directory(&mut dirs, dir.into());
    }
    assert_eq!(dirs, [PathBuf::from("ab"), PathBuf::from("a")]);
}
