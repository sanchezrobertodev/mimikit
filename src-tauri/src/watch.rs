//! Live folder watching: debounced file events are applied to the index and announced to the UI.

use std::path::PathBuf;
use std::time::Duration;

use notify_debouncer_full::DebouncedEvent;
use notify_debouncer_full::notify::event::{EventKind, ModifyKind, RenameMode};
use notify_debouncer_full::notify::{RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{DebounceEventResult, Debouncer, new_debouncer_opt};
use rusqlite::Result as SqlResult;
use tauri::{AppHandle, Emitter, Manager};

use crate::AppState;
use crate::{
    db::Root,
    scan::{self, Change},
};

mod index;
pub(crate) use index::Index;

pub struct Watcher {
    _watch: Debouncer<RecommendedWatcher, Index>,
    index: Index,
}

pub(crate) fn index(state: &AppState, id: i64) -> Option<Index> {
    state.watchers.lock().unwrap().get(&id).map(|w| w.index.clone())
}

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
        c.apply(conn, id, &mut ids).map(|_| ())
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
    let dirs = apply_events(&state.db, root, events, touched, stop, |conn, ids, folders_changed| {
        crate::emit_delta(app, conn, ids);
        // Even an empty folder can have a pin or custom appearance. Keep
        // this independent of the asset sequence and duplicate analysis.
        if folders_changed {
            let _ = app.emit("folders-changed", ());
        }
    })?;
    if !touched.is_empty() {
        crate::audio::fill_audio(&state.db, root.id, path, &[], Some(touched), stop, |conn, ids| {
            crate::emit_delta(app, conn, ids)
        })?;
    }
    let Some(dirs) = dirs else { return Ok(false) };
    if full_walk || dirs.len() > 64 {
        return Ok(false);
    }
    let index = index(&state, root.id);
    for dir in dirs {
        let monitor = scan::Monitor {
            index: index.as_ref(),
            phase: &mut |_, _| {},
        };
        let (_, complete) = scan::reconcile_live(&state.db, root.id, path, &dir, stop, monitor, |conn, _, ids| {
            touched.extend_from_slice(ids);
            crate::emit_delta(app, conn, ids);
        })?;
        if !complete {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Return dirty subtrees, or None when the entire root needs verification.
fn apply_events(
    db: &std::sync::Mutex<rusqlite::Connection>,
    root: &Root,
    events: Vec<DebouncedEvent>,
    touched: &mut Vec<i64>,
    stop: &std::sync::atomic::AtomicBool,
    mut notify: impl FnMut(&rusqlite::Connection, &[i64], bool),
) -> SqlResult<Option<Vec<PathBuf>>> {
    let path = std::path::Path::new(&root.path);
    let mut dirs = Vec::new();
    let mut batch = Vec::new();
    let mut flush = |batch: &mut Vec<Change>| -> SqlResult<()> {
        if batch.is_empty() {
            return Ok(());
        }
        {
            let conn = db.lock().unwrap();
            for item in batch.iter_mut() {
                item.lookup(&conn, root.id)?;
            }
        }
        for item in batch.iter_mut() {
            item.verify(path);
        }
        let mut conn = db.lock().unwrap();
        let tx = conn.transaction()?;
        if crate::db::root(&tx, root.id)?.path != root.path {
            return Ok(());
        }
        let start = touched.len();
        let mut folders_changed = false;
        for item in batch.drain(..) {
            folders_changed |= item.apply(&tx, root.id, touched)?;
        }
        tx.commit()?;
        if folders_changed || touched.len() > start {
            notify(&conn, &touched[start..], folders_changed);
        }
        Ok(())
    };
    // A full walk can repair membership, but cannot infer an edited file's
    // old name. Skip only the uncertain event and keep rename pairs in order.
    let mut verify_root = false;
    'delivery: for event in events {
        if stop.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(None);
        }
        if event.paths.is_empty() || event.need_rescan() || matches!(event.kind, EventKind::Any | EventKind::Other) {
            verify_root = true;
            continue;
        }
        for p in &event.paths {
            if p == path || !p.starts_with(path) {
                verify_root = true;
                continue 'delivery;
            }
            match std::fs::symlink_metadata(p) {
                Ok(meta) if !meta.is_symlink() => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                _ => {
                    verify_root = true;
                    continue 'delivery;
                }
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
                    verify_root = true;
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
                    verify_root = true;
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
    Ok((!verify_root).then_some(dirs))
}

pub fn start(app: AppHandle, root_id: i64, root: PathBuf) -> Result<Watcher, String> {
    let handler_root = root.clone();
    let index = Index::new(root.clone());
    let handler = move |res: DebounceEventResult| {
        let (rescan, events) = delivery(res);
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
    };
    let mut debouncer = new_debouncer_opt::<_, RecommendedWatcher, _>(
        Duration::from_millis(400),
        None,
        handler,
        index.clone(),
        Default::default(),
    )
    .map_err(|e| e.to_string())?;
    debouncer
        .watch(&root, RecursiveMode::Recursive)
        .map_err(|e| e.to_string())?;
    Ok(Watcher {
        _watch: debouncer,
        index,
    })
}

fn delivery(res: DebounceEventResult) -> (bool, Vec<DebouncedEvent>) {
    let Ok(mut events) = res else { return (true, vec![]) };
    // A rescan flag means events were lost. A rename may now refer to a
    // replacement at the same path, so never replay part of that history.
    if events.iter().any(|e| e.need_rescan()) {
        return (true, vec![]);
    }
    events.retain(|e| !matches!(e.kind, EventKind::Access(_)));
    (false, events)
}

#[test]
fn rescan_never_replays_a_rename_from_an_incomplete_delivery() {
    use notify_debouncer_full::notify::{Event, event::Flag};
    use std::time::Instant;
    let pair = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
        .add_path("before".into())
        .add_path("after".into());
    let lost = Event::new(EventKind::Other).set_flag(Flag::Rescan);
    let (scan, events) = delivery(Ok(vec![
        DebouncedEvent::new(lost, Instant::now()),
        DebouncedEvent::new(pair, Instant::now()),
    ]));
    assert!(scan && events.is_empty());
}

#[test]
fn empty_folder_moves_notify_once_after_commit_without_asset_ids() {
    use crate::db;
    use notify_debouncer_full::notify::Event;
    use std::{fs, sync::Mutex, time::Instant};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let conn = db::open_memory();
    conn.execute("INSERT INTO roots(path) VALUES(?)", [path.to_string_lossy()])
        .unwrap();
    let root = db::root(&conn, conn.last_insert_rowid()).unwrap();
    conn.execute(
        "INSERT INTO folder_state(root_id,path,pinned,tint) VALUES (?1,'one/child',1,NULL), (?1,'two',NULL,'#123456')",
        [root.id],
    )
    .unwrap();
    fs::create_dir_all(path.join("one/child")).unwrap();
    fs::create_dir(path.join("two")).unwrap();
    let db = Mutex::new(conn);
    let rename = |from: &str, to: &str| {
        let event = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path(path.join(from))
            .add_path(path.join(to));
        DebouncedEvent::new(event, Instant::now())
    };
    fs::rename(path.join("one"), path.join("art")).unwrap();
    fs::rename(path.join("two"), path.join("tiles")).unwrap();
    let events = vec![rename("one", "art"), rename("two", "tiles")];
    let mut touched = vec![];
    let mut notified = 0;
    let mut notify = |conn: &rusqlite::Connection, ids: &[i64], folders: bool| {
        assert!(folders && ids.is_empty() && conn.is_autocommit());
        let saved: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM folder_state WHERE (path='art/child' AND pinned=1) OR (path='tiles' AND tint='#123456')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(saved, 2);
        notified += 1;
    };
    // A duplicate delivery must not start another preference refresh.
    for delivery in [events.clone(), events] {
        apply_events(&db, &root, delivery, &mut touched, &Default::default(), &mut notify).unwrap();
    }
    assert_eq!(notified, 1);
    assert!(touched.is_empty());
}

#[test]
fn edited_renames_survive_root_fallback() {
    use crate::db;
    use notify_debouncer_full::notify::Event;
    use std::{fs, sync::Mutex, time::Instant};
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let conn = db::open_memory();
    conn.execute("INSERT INTO roots(path) VALUES(?)", [path.to_string_lossy()])
        .unwrap();
    let root = db::root(&conn, conn.last_insert_rowid()).unwrap();
    let db = Mutex::new(conn);
    let scan = || scan::scan_root(&db, root.id, path, |_, _, _| {}).unwrap();
    for name in ["a.txt", "b.txt"] {
        fs::write(path.join(name), "before").unwrap();
    }
    assert_eq!(scan(), Some(2));
    let assets = db::assets(&db.lock().unwrap(), None).unwrap();
    let mut events = vec![];
    for a in &assets {
        let conn = db.lock().unwrap();
        db::add_tag(&conn, &[a.id], "keep").unwrap();
        db::set_rating(&conn, &[a.id], 5).unwrap();
        let group = db::create_collection(&conn, &a.name, None).unwrap();
        db::set_in_collection(&conn, group, &[a.id], true).unwrap();
        let from = path.join(&a.name);
        let to = path.join(format!("new-{}", a.name));
        fs::rename(&from, &to).unwrap();
        fs::write(&to, "edited after moving").unwrap();
        let event = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path(from)
            .add_path(to);
        events.push(DebouncedEvent::new(event, Instant::now()));
    }
    let root_event = Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path.into());
    events.insert(1, DebouncedEvent::new(root_event, Instant::now()));
    let mut touched = vec![];
    let dirs = apply_events(&db, &root, events, &mut touched, &Default::default(), |_, _, _| {}).unwrap();
    assert!(dirs.is_none());
    assert_eq!(scan(), Some(2));
    let conn = db.lock().unwrap();
    let current = db::assets(&conn, None).unwrap();
    let groups = db::collections(&conn).unwrap();
    for a in assets {
        let row = current.iter().find(|b| b.name == format!("new-{}", a.name)).unwrap();
        assert_eq!(row.id, a.id);
        assert_eq!(row.tags, ["keep"]);
        assert_eq!(row.rating, 5);
        assert!(groups.iter().any(|g| g.name == a.name && g.asset_ids == [a.id]));
        assert!(touched.contains(&a.id));
    }
}

#[test]
fn nested_events_are_walked_once_without_merging_similar_names() {
    let mut dirs = vec![];
    for dir in ["a/b/c", "ab", "a/b", "a", "a/b", "ab/c"] {
        dirty_directory(&mut dirs, dir.into());
    }
    assert_eq!(dirs, [PathBuf::from("ab"), PathBuf::from("a")]);
}
