//! One low-priority worker, released after the first library paint. Coalesce
//! watcher bursts per root and let a full scan supersede individual deltas.
use super::index;
use crate::{AppState, background::Availability, db, err, refresh::Mode};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
struct Work {
    ids: Option<Vec<i64>>,
    force: bool,
    explicit: bool,
}

#[derive(Default)]
struct Queue {
    ready: bool,
    paused: bool,
    active: Option<Arc<AtomicBool>>,
    pending: BTreeMap<i64, Work>,
    done: usize,
    total: usize,
    failed: HashSet<i64>,
    revision: u64,
}

impl Queue {
    fn enqueue(&mut self, root: i64, work: Work) {
        if self.paused {
            return;
        }
        let entry = self.pending.entry(root).or_insert_with(|| Work {
            ids: Some(vec![]),
            ..Work::default()
        });
        entry.explicit |= work.explicit;
        entry.force |= work.force;
        entry.ids = match (entry.ids.take(), work.ids) {
            (Some(mut a), Some(b)) if a.len() + b.len() <= 2048 => {
                a.extend(b);
                Some(a)
            }
            _ => None,
        };
    }

    fn start(&mut self) -> bool {
        if !self.ready || self.paused || self.active.is_some() || self.pending.is_empty() {
            return false;
        }
        self.done = 0;
        self.total = 0;
        self.active = Some(Arc::default());
        true
    }

    fn cancel(&mut self) {
        self.pending.clear();
        if let Some(stop) = &self.active {
            stop.store(true, Ordering::Relaxed);
        }
        self.paused = true;
        self.revision += 1;
    }
}

pub(crate) struct Jobs {
    cache: PathBuf,
    queue: Mutex<Queue>,
}

impl Jobs {
    pub(crate) fn new(cache: PathBuf) -> Self {
        Self {
            cache,
            queue: Mutex::default(),
        }
    }

    pub(crate) fn manual(&self) {
        let mut q = self.queue.lock().unwrap();
        q.cancel();
        q.paused = false;
    }
}

pub(crate) fn changed(app: &AppHandle, root: i64, ids: Option<&[i64]>, explicit: bool) {
    let state = app.state::<AppState>();
    let mut q = state.archives.queue.lock().unwrap();
    q.enqueue(
        root,
        Work {
            ids: ids.map(<[_]>::to_vec),
            force: ids.is_some(),
            explicit,
        },
    );
    dispatch(app, &mut q);
}

fn dispatch(app: &AppHandle, q: &mut Queue) {
    if q.start() {
        let app = app.clone();
        std::thread::spawn(move || {
            crate::low_priority();
            let state = app.state::<AppState>();
            let jobs = &state.archives;
            loop {
                let (root, work, stop) = {
                    let mut q = jobs.queue.lock().unwrap();
                    let Some((root, work)) = q.pending.pop_first() else {
                        q.active = None;
                        q.revision += 1;
                        return;
                    };
                    let stop = Arc::default();
                    q.active = Some(Arc::clone(&stop));
                    (root, work, stop)
                };
                let result = run(&state, root, &work, &stop);
                let mut q = jobs.queue.lock().unwrap();
                if !stop.load(Ordering::Relaxed) {
                    match result {
                        Ok(false) if work.ids.is_none() => {
                            q.failed.remove(&root);
                        }
                        Ok(false) => {}
                        _ => {
                            q.failed.insert(root);
                        }
                    }
                    q.revision += 1;
                }
            }
        });
    }
}

fn run(state: &AppState, root: i64, work: &Work, stop: &AtomicBool) -> Result<bool, String> {
    let jobs = &state.archives;
    let library = index::reader(&state.db_path()).map_err(err)?;
    if !library
        .query_row("SELECT EXISTS(SELECT 1 FROM roots WHERE id=?1)", [root], |r| {
            r.get::<_, bool>(0)
        })
        .map_err(err)?
    {
        if jobs.cache.exists() {
            index::prune(&index::writer(&jobs.cache).map_err(err)?, root, &[], None).map_err(err)?;
        }
        return Ok(false);
    }
    {
        let bg = state.background.lock().unwrap();
        if (!work.explicit && bg.mode == Mode::Manual)
            || matches!(
                bg.status(root),
                Availability::Offline | Availability::Incomplete | Availability::Pending
            )
        {
            return Ok(false);
        }
    }
    let sources = index::sources(&library, root, work.ids.as_deref()).map_err(err)?;
    if stop.load(Ordering::Relaxed) || (sources.is_empty() && !jobs.cache.exists()) {
        return Ok(false);
    }
    let mut conn = index::writer(&jobs.cache).map_err(err)?;
    index::prune(&conn, root, &sources, work.ids.as_deref()).map_err(err)?;
    jobs.queue.lock().unwrap().total += sources.len();
    let mut failed = false;
    for source in sources {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        failed |= source.update(&mut conn, work.force, stop)?;
        let mut q = jobs.queue.lock().unwrap();
        q.done += 1;
        q.revision += 1;
    }
    Ok(failed)
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Action {
    Start,
    Cancel,
    Retry,
    Rebuild,
}

#[tauri::command(async)]
pub(crate) fn archive_action(app: AppHandle, state: State<'_, AppState>, action: Action) -> Result<(), String> {
    let roots = if matches!(action, Action::Retry | Action::Rebuild) {
        db::roots(&state.db.lock().unwrap()).map_err(err)?
    } else {
        vec![]
    };
    let mut q = state.archives.queue.lock().unwrap();
    match action {
        Action::Start => q.ready = true,
        Action::Cancel => q.cancel(),
        Action::Retry | Action::Rebuild => {
            q.paused = false;
            q.failed.clear();
            for root in roots {
                q.enqueue(
                    root.id,
                    Work {
                        ids: None,
                        force: matches!(action, Action::Rebuild),
                        explicit: true,
                    },
                );
            }
        }
    }
    dispatch(&app, &mut q);
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct Status {
    busy: bool,
    paused: bool,
    done: usize,
    total: usize,
    failed: usize,
    revision: u64,
    manual: bool,
    offline: usize,
    incomplete: bool,
}

#[tauri::command]
pub(crate) fn archive_status(state: State<'_, AppState>) -> Status {
    let bg = state.background.lock().unwrap();
    let q = state.archives.queue.lock().unwrap();
    Status {
        busy: q.active.is_some() || !q.pending.is_empty(),
        paused: q.paused,
        done: q.done,
        total: q.total,
        failed: q.failed.len(),
        revision: q.revision,
        manual: bg.mode == Mode::Manual,
        offline: bg
            .availability
            .values()
            .filter(|s| **s == Availability::Offline)
            .count(),
        incomplete: bg
            .availability
            .values()
            .any(|s| matches!(s, Availability::Pending | Availability::Incomplete)),
    }
}

#[tauri::command]
pub(crate) async fn archive_search(
    app: AppHandle,
    query: String,
    filter: String,
    after: Option<(i64, i64)>,
) -> Result<index::Page, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let offline: Vec<_> = state
            .background
            .lock()
            .unwrap()
            .availability
            .iter()
            .filter_map(|(&id, &s)| (s == Availability::Offline).then_some(id))
            .collect();
        index::search(
            &state.archives.cache,
            &state.db_path(),
            &query,
            &filter,
            after,
            &offline,
        )
        .map_err(err)
    })
    .await
    .map_err(err)?
}

#[test]
fn one_worker_waits_for_paint_and_coalesces_scan_and_watcher_requests() {
    let mut q = Queue::default();
    q.enqueue(
        1,
        Work {
            ids: Some(vec![4]),
            ..Work::default()
        },
    );
    assert!(!q.start());
    q.ready = true;
    assert!(q.start());
    q.enqueue(
        1,
        Work {
            ids: Some(vec![6]),
            ..Work::default()
        },
    );
    assert_eq!(q.pending[&1].ids.as_deref(), Some([4, 6].as_slice()));
    q.enqueue(
        1,
        Work {
            explicit: true,
            force: true,
            ids: None,
        },
    );
    q.enqueue(
        1,
        Work {
            ids: Some(vec![8]),
            ..Work::default()
        },
    );
    assert!(!q.start());
    assert!(q.pending[&1].ids.is_none() && q.pending[&1].force && q.pending[&1].explicit);
    q.cancel();
    assert!(q.active.unwrap().load(Ordering::Relaxed));
    assert!(q.paused && q.pending.is_empty());
}
