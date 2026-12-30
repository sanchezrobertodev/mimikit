//! One queue for watcher setup, catch-up scans and subsequent watcher deliveries.
//! The queue lock never covers filesystem access or database work.
use crate::refresh::Mode;
use crate::{AppState, db::Root, maintenance, timings, watch};
use notify_debouncer_full::{DebouncedEvent, file_id::FileId};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

const WORKERS: usize = 2;
const EVENT_LIMIT: usize = 2048;
type Stop = Arc<AtomicBool>;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Availability {
    #[default]
    Pending,
    Online,
    Offline,
    Incomplete,
    Saved,
}

impl Availability {
    pub fn completed(scanned: Option<usize>, verified: bool, stopped: bool) -> Self {
        match (scanned, verified, stopped) {
            (_, _, true) => Self::Incomplete,
            (None, _, _) => Self::Offline,
            (_, true, _) => Self::Online,
            _ => Self::Incomplete,
        }
    }
}

fn volume(id: Option<FileId>) -> u64 {
    match id {
        Some(FileId::Inode { device_id, .. }) => device_id,
        Some(FileId::HighRes {
            volume_serial_number, ..
        }) => volume_serial_number,
        Some(FileId::LowRes {
            volume_serial_number, ..
        }) => volume_serial_number.into(),
        None => 0, // Unidentifiable volumes share a conservative fallback lane.
    }
}

struct Job {
    root: Root,
    volume: Option<u64>,
    explicit: bool,
    scan: bool,
    events: Vec<DebouncedEvent>,
    stop: Stop,
}

impl Job {
    fn bound_events(&mut self) {
        if self.events.len() > EVENT_LIMIT {
            // Keeping only moves could separate a rename from an earlier
            // removal of an unrelated file at its source path.
            self.events = vec![];
            self.scan = true;
        }
    }

    fn new(root: Root, explicit: bool, scan: bool, events: Vec<DebouncedEvent>) -> Self {
        Self {
            root,
            explicit,
            scan,
            events,
            volume: None,
            stop: Stop::default(),
        }
    }
}

struct Active {
    stop: Stop,
    // Watcher-only work may be followed by a queued scan. Stopping that
    // scan must not discard an unrelated rename waiting to be applied.
    scan: bool,
}

#[derive(Default)]
pub(crate) struct Queue {
    pub mode: Mode,
    checked: HashMap<i64, Instant>,
    pending: VecDeque<Job>,
    active: HashMap<i64, Active>,
    volumes: HashSet<u64>,
    pub visible: Option<i64>,
    pub availability: HashMap<i64, Availability>,
    dirty: bool,
}

impl Queue {
    pub fn new(mode: Mode) -> Self {
        Self {
            mode,
            ..Self::default()
        }
    }

    pub fn status(&self, id: i64) -> Availability {
        match self.availability.get(&id).copied() {
            None | Some(Availability::Online) if self.mode == Mode::Manual => Availability::Saved,
            status => status.unwrap_or_default(),
        }
    }

    pub fn due(&self, id: i64) -> bool {
        !self.active.contains_key(&id)
            && !self.pending.iter().any(|job| job.root.id == id)
            && self
                .mode
                .interval()
                .is_some_and(|interval| self.checked.get(&id).is_none_or(|t| t.elapsed() >= interval))
    }

    pub fn defer_duplicates(&mut self) -> bool {
        let busy = !self.active.is_empty() || !self.pending.is_empty();
        self.dirty |= busy;
        busy
    }

    fn push(&mut self, mut job: Job) {
        job.bound_events();
        if job.scan {
            self.availability.insert(job.root.id, Availability::Pending);
        }
        if let Some(next) = self.pending.iter_mut().find(|p| p.root.id == job.root.id) {
            next.events.append(&mut job.events);
            next.bound_events();
            if next.scan {
                self.availability.insert(next.root.id, Availability::Pending);
            }
            next.scan |= job.scan;
            next.explicit |= job.explicit;
            if job.scan {
                next.stop = job.stop;
            }
        } else {
            self.pending.push_back(job);
        }
    }

    fn take(&mut self) -> Option<Job> {
        if self.active.len() >= WORKERS {
            return None;
        }
        let (index, _) = self
            .pending
            .iter()
            .enumerate()
            .filter(|(_, j)| {
                !self.active.contains_key(&j.root.id)
                    && (j.stop.load(Ordering::Acquire) || !j.volume.is_some_and(|v| self.volumes.contains(&v)))
            })
            .max_by_key(|(i, j)| {
                (
                    j.explicit,
                    Some(j.root.id) == self.visible,
                    !j.events.is_empty(),
                    std::cmp::Reverse(*i),
                )
            })?;
        let job = self.pending.remove(index)?;
        self.active.insert(
            job.root.id,
            Active {
                stop: job.stop.clone(),
                scan: job.scan,
            },
        );
        Some(job)
    }

    // Resolve volume IDs on workers, never on the launch thread. Park a conflict
    // instead of occupying a worker while an unrelated drive could make progress.
    fn claim(&mut self, mut job: Job, device: u64) -> Option<Job> {
        // Cancellation may arrive while the worker is resolving the volume.
        // Finish without waiting for another root or releasing its reservation.
        if job.stop.load(Ordering::Acquire) {
            job.volume = None;
            return Some(job);
        }
        job.volume = Some(device);
        if self.volumes.insert(device) {
            return Some(job);
        }
        self.active.remove(&job.root.id);
        if let Some(i) = self.pending.iter().position(|j| j.root.id == job.root.id) {
            let mut newer = self.pending.remove(i).unwrap();
            job.events.append(&mut newer.events);
            job.bound_events();
            if job.scan {
                self.availability.insert(job.root.id, Availability::Pending);
            }
            if newer.scan {
                job.stop = newer.stop;
            }
            job.scan |= newer.scan;
            job.explicit |= newer.explicit;
        }
        self.pending.push_front(job);
        None
    }

    fn finish(&mut self, job: &Job, changed: bool) -> (bool, bool) {
        if job.scan {
            self.checked.insert(job.root.id, Instant::now());
        }
        self.active.remove(&job.root.id);
        if let Some(device) = job.volume {
            self.volumes.remove(&device);
        }
        self.dirty |= changed;
        let idle = self.active.is_empty() && self.pending.is_empty();
        let finished = !self.pending.iter().any(|j| j.root.id == job.root.id);
        (finished, idle && std::mem::take(&mut self.dirty))
    }

    pub fn has_work(&self, id: i64) -> bool {
        self.active.contains_key(&id) || self.pending.iter().any(|job| job.root.id == id)
    }

    // A pending walk has nothing to unwind. Remove it synchronously so Stop
    // doesn't wait in line behind a different root's scan. Keep watcher events.
    pub fn cancel(&mut self, id: i64) -> bool {
        let running = self.active.get(&id).filter(|worker| worker.scan);
        if let Some(worker) = running {
            worker.stop.store(true, Ordering::Release);
        }
        let Some(i) = self.pending.iter().position(|j| j.root.id == id && j.scan) else {
            return false;
        };
        if self.pending[i].events.is_empty() {
            self.pending.remove(i);
        } else {
            // Explicit extraction events must still be applied in Manual mode.
            self.pending[i].scan = false;
        }
        if running.is_some() {
            return false; // The active worker supplies the final committed count.
        }
        self.checked.insert(id, Instant::now());
        self.record(id, Availability::Incomplete);
        true
    }

    pub fn remove(&mut self, id: i64) {
        if let Some(worker) = self.active.get(&id) {
            worker.stop.store(true, Ordering::Release);
        }
        self.checked.remove(&id);
        self.availability.remove(&id);
        self.pending.retain(|j| j.root.id != id);
    }

    fn begin_walk(&mut self, id: i64) {
        if let Some(worker) = self.active.get_mut(&id) {
            worker.scan = true;
            // An event-only delivery can require full verification, even on a
            // saved root with no availability record yet. Never revive a removal.
            if !worker.stop.load(Ordering::Acquire) {
                self.availability.insert(id, Availability::Pending);
            }
        }
    }

    pub fn record(&mut self, id: i64, result: Availability) -> Availability {
        if let Some(worker) = self.active.get_mut(&id) {
            worker.scan = false;
        }
        let status = if self.pending.iter().any(|j| j.root.id == id && j.scan) {
            Availability::Pending
        } else {
            result
        };
        // Removing a root cancels its worker. Its late completion must not restore it.
        if let Some(current) = self.availability.get_mut(&id) {
            *current = status;
        }
        self.status(id)
    }
}

pub fn enqueue(app: &AppHandle, root: Root, explicit: bool, scan: bool, events: Vec<DebouncedEvent>) {
    let state = app.state::<AppState>();
    {
        let mut queue = state.background.lock().unwrap();
        if !explicit && queue.mode == Mode::Manual {
            return;
        }
        if !events.is_empty() {
            let backlog = queue
                .pending
                .iter()
                .find(|p| p.root.id == root.id)
                .map_or(0, |j| j.events.len());
            timings::start().finish("watch.backlog", backlog + events.len());
        }
        let id = root.id;
        state.scanning.lock().unwrap().insert(id);
        queue.push(Job::new(root, explicit, scan, events));
        if scan && !queue.active.get(&id).is_some_and(|worker| worker.scan) {
            crate::scan_progress(app, id, 0, crate::ScanPhase::Queued, Availability::Pending);
        }
    }
    dispatch(app);
}

fn dispatch(app: &AppHandle) {
    let state = app.state::<AppState>();
    loop {
        let Some(job) = state.background.lock().unwrap().take() else {
            return;
        };
        let app = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let state = app.state::<AppState>();
            let identity = if job.stop.load(Ordering::Acquire) {
                None
            } else {
                maintenance::identity(Path::new(&job.root.path))
            };
            // Let previews use the root even when the traversal has to wait for its volume.
            if job.scan
                && !job.stop.load(Ordering::Acquire)
                && job.volume.is_none()
                && !state.watchers.lock().unwrap().contains_key(&job.root.id)
                && let Err(e) = app.asset_protocol_scope().allow_directory(&job.root.path, true)
            {
                eprintln!("asset scope {}: {e}", job.root.path);
            }
            let claimed = state.background.lock().unwrap().claim(job, volume(identity));
            if let Some(job) = claimed {
                run(&app, &state, job, identity);
            }
            dispatch(&app);
        });
    }
}

fn run(app: &AppHandle, state: &AppState, mut job: Job, identity: Option<FileId>) {
    let id = job.root.id;
    let current = || crate::with_db(state, |c| crate::db::root(c, id)).is_ok_and(|r| r.path == job.root.path);
    let mut changed = Vec::new();
    if current() {
        let manual = state.background.lock().unwrap().mode == Mode::Manual;
        // Explicit imports supply their own exact list of published files.
        if manual && !job.explicit {
            job.events.clear();
            if job.scan {
                job.stop.store(true, Ordering::Release);
            }
        }
        if job.scan && !job.stop.load(Ordering::Acquire) {
            crate::scan_progress(app, id, 0, crate::ScanPhase::Preparing, Availability::Pending);
        }
        if job.scan && !manual && !job.stop.load(Ordering::Acquire) && !state.watchers.lock().unwrap().contains_key(&id)
        {
            let timer = timings::start();
            crate::activate_root(app, &job.root);
            timer.finish("watch.start", 1);
        }
        if !job.events.is_empty() && !job.stop.load(Ordering::Acquire) {
            match watch::process(
                app,
                &job.root,
                std::mem::take(&mut job.events),
                &mut changed,
                &job.stop,
                job.scan,
            ) {
                Ok(complete) => job.scan |= !complete,
                Err(e) => {
                    eprintln!("watch: {e}");
                    job.scan = true;
                }
            }
        }
        if job.scan {
            state.background.lock().unwrap().begin_walk(id);
            crate::run_scan(app, &job.root, identity, &job.stop, &mut changed);
        }
    }
    let notify = {
        let mut queue = state.background.lock().unwrap();
        let (finished, notify) = queue.finish(&job, !changed.is_empty() || state.duplicates.needs_retry());
        if finished {
            state.scanning.lock().unwrap().remove(&id);
        }
        notify
    };
    if notify {
        let metadata =
            crate::with_db(state, |c| c.execute("DELETE FROM visibility_change", [])).map_or(true, |n| n > 0);
        let _ = app.emit("assets-changed", metadata);
    }
    if !job.stop.load(Ordering::Acquire) && (job.scan || !changed.is_empty()) {
        crate::archive::jobs::changed(app, id, (!job.scan).then_some(changed.as_slice()), job.explicit);
    }
    if !changed.is_empty() {
        crate::analysis::changed(app, &changed);
        crate::meaning::changed(app, &changed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn job(id: i64) -> Job {
        Job::new(
            Root {
                id,
                path: id.to_string(),
                missing: false,
            },
            false,
            true,
            vec![],
        )
    }

    #[test]
    fn a_burst_during_a_walk_waits_and_overflow_becomes_one_full_check() {
        use notify_debouncer_full::notify::{Event, EventKind};
        let mut q = Queue::default();
        q.push(job(1));
        let active = q.take().unwrap();
        let active = q.claim(active, 1).unwrap();
        for _ in 0..=EVENT_LIMIT {
            let mut next = job(1);
            next.scan = false;
            next.events
                .push(DebouncedEvent::new(Event::new(EventKind::Any), Instant::now()));
            q.push(next);
        }
        assert_eq!(q.pending.len(), 1);
        assert!(q.take().is_none());
        q.finish(&active, false);
        let retry = q.take().unwrap();
        assert!(retry.scan && retry.events.is_empty());
        assert!(q.take().is_none());
    }

    #[test]
    fn overflow_never_replays_a_rename_without_its_removal_history() {
        use notify_debouncer_full::notify::{
            Event, EventKind,
            event::{CreateKind, ModifyKind, RemoveKind, RenameMode},
        };
        let mut pending = job(1);
        pending.scan = false;
        pending.events = vec![DebouncedEvent::new(Event::new(EventKind::Any), Instant::now()); EVENT_LIMIT - 2];
        for kind in [EventKind::Remove(RemoveKind::File), EventKind::Create(CreateKind::File)] {
            pending.events.push(DebouncedEvent::new(
                Event::new(kind).add_path("before".into()),
                Instant::now(),
            ));
        }
        let pair = Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path("before".into())
            .add_path("after".into());
        pending.events.push(DebouncedEvent::new(pair, Instant::now()));
        pending.bound_events();
        assert!(pending.scan);
        assert!(
            pending.events.is_empty(),
            "a rename alone would move the removed asset's metadata"
        );
    }

    #[test]
    fn manual_skips_automatic_checks_but_accepts_an_explicit_scan() {
        let mut q = Queue::new(Mode::Manual);
        assert_eq!(q.status(1), Availability::Saved);
        assert!(!q.due(1));
        let mut explicit = job(1);
        explicit.explicit = true;
        q.push(explicit);
        let j = q.take().unwrap();
        let j = q.claim(j, 1).unwrap();
        q.record(1, Availability::Online);
        q.finish(&j, false);
        assert_eq!(q.status(1), Availability::Saved);
        q.checked
            .insert(1, Instant::now() - std::time::Duration::from_secs(301));
        q.mode = Mode::Smart;
        assert!(!q.due(1));
        q.mode = Mode::Verify;
        assert!(q.due(1));
    }

    #[test]
    fn a_saved_root_is_unverified_until_a_complete_walk() {
        use Availability::*;
        let mut q = Queue::default();
        q.push(job(1));
        assert_eq!(q.availability[&1], Pending);
        let _active = q.take().unwrap();
        assert_eq!(q.record(1, Availability::completed(None, false, false)), Offline);
        assert_eq!(Availability::completed(Some(3), false, false), Incomplete);
        assert_eq!(Availability::completed(Some(3), true, true), Incomplete);
        assert_eq!(q.record(1, Availability::completed(Some(0), true, false)), Online);
        q.push(job(1));
        assert_eq!(q.record(1, Online), Pending);
        q.remove(1);
        q.record(1, Incomplete);
        assert!(!q.availability.contains_key(&1));
    }

    #[test]
    fn blocked_drive_does_not_occupy_both_workers_and_completion_is_coalesced() {
        let mut q = Queue::default();
        for id in 1..=3 {
            q.push(job(id));
        }
        let first = q.take().unwrap();
        let slow = q.claim(first, 10).unwrap();
        let second = q.take().unwrap();
        assert!(q.claim(second, 10).is_none());
        let other = q.take().unwrap();
        assert_eq!(other.root.id, 3);
        let other = q.claim(other, 20).unwrap();
        assert!(q.defer_duplicates());
        assert!(q.take().is_none());
        assert_eq!(q.finish(&other, true), (true, false));
        assert!(q.take().is_none());
        assert_eq!(q.finish(&slow, false), (true, false));
        let last = q.take().unwrap();
        let last = q.claim(last, 10).unwrap();
        assert_eq!(q.finish(&last, false), (true, true));
        assert!(!q.defer_duplicates());
        assert!(q.take().is_none());
    }

    #[test]
    fn stop_unqueues_a_blocked_volume_and_a_retry_gets_a_fresh_token() {
        let mut q = Queue::default();
        q.push(job(1));
        let first = q.take().unwrap();
        let first = q.claim(first, 10).unwrap();
        q.push(job(2));
        let queued = q.take().unwrap();
        assert!(q.claim(queued, 10).is_none());
        assert!(q.cancel(2));
        assert_eq!(q.status(2), Availability::Incomplete);
        assert!(!q.due(2));
        assert!(!q.has_work(2));
        assert!(!first.stop.load(Ordering::Acquire));
        q.push(job(2));
        let retry = q.take().unwrap();
        assert!(q.claim(retry, 10).is_none());
        q.finish(&first, false);
        let retry = q.take().unwrap();
        assert_eq!(retry.root.id, 2);
        assert!(!retry.stop.load(Ordering::Acquire));
        assert_eq!(q.status(2), Availability::Pending);
    }

    #[test]
    fn queued_stop_keeps_explicit_imports_and_their_fallback_in_manual_mode() {
        use notify_debouncer_full::notify::{Event, EventKind};
        let mut q = Queue::new(Mode::Manual);
        let mut import = job(1);
        import.explicit = true;
        import.scan = false;
        import
            .events
            .push(DebouncedEvent::new(Event::new(EventKind::Any), Instant::now()));
        q.push(import);
        q.push(job(1));
        assert!(q.cancel(1));
        assert!(q.has_work(1));
        let queued = q.take().unwrap();
        assert!(queued.explicit && !queued.scan && queued.events.len() == 1);
        // A restored manual root has not yet emitted a scan status.
        q.availability.clear();
        q.begin_walk(1);
        assert_eq!(q.status(1), Availability::Pending);
        assert_eq!(q.record(1, Availability::Online), Availability::Saved);
        q.remove(1);
        q.begin_walk(1);
        assert!(!q.availability.contains_key(&1));
    }

    #[test]
    fn stopping_during_volume_lookup_cannot_release_another_jobs_lane() {
        let mut q = Queue::default();
        q.push(job(1));
        q.push(job(2));
        let first = q.take().unwrap();
        let first = q.claim(first, 10).unwrap();
        let second = q.take().unwrap();
        assert!(!q.cancel(2));
        let stopped = q.claim(second, 10).unwrap();
        assert!(stopped.stop.load(Ordering::Acquire));
        q.finish(&stopped, false);
        assert!(q.volumes.contains(&10));
        q.finish(&first, false);
    }

    #[test]
    fn stop_after_a_retry_leaves_watcher_delivery_intact() {
        use notify_debouncer_full::notify::{Event, EventKind};
        let mut q = Queue::default();
        q.push(job(1));
        let active = q.take().unwrap();
        let active = q.claim(active, 1).unwrap();
        q.push(job(1));
        let mut event = job(1);
        event.scan = false;
        event
            .events
            .push(DebouncedEvent::new(Event::new(EventKind::Any), Instant::now()));
        q.push(event);
        assert!(!q.cancel(1));
        assert!(active.stop.load(Ordering::Acquire));
        assert_eq!(q.record(1, Availability::Incomplete), Availability::Incomplete);
        q.finish(&active, false);
        let event = q.take().unwrap();
        assert!(!event.scan);
        assert_eq!(event.events.len(), 1);
        assert!(!event.stop.load(Ordering::Acquire));
    }

    #[test]
    fn explicit_and_visible_folders_go_first_and_cancel_preserves_events() {
        use notify_debouncer_full::notify::{Event, EventKind};
        let mut q = Queue::default();
        for id in 1..=3 {
            q.push(job(id));
        }
        q.visible = Some(2);
        let mut explicit = job(3);
        explicit.explicit = true;
        q.push(explicit);
        let first = q.take().unwrap();
        assert_eq!(first.root.id, 3);
        let first = q.claim(first, 1).unwrap();
        let second = q.take().unwrap();
        assert_eq!(second.root.id, 2);
        assert!(q.claim(second, 1).is_none());
        let mut event = job(3);
        event.scan = false;
        event.events.push(DebouncedEvent::new(
            Event::new(EventKind::Any),
            std::time::Instant::now(),
        ));
        q.push(event);
        q.cancel(3);
        assert!(first.stop.load(Ordering::Acquire));
        assert_eq!(q.finish(&first, true), (false, false));
        let visible = q.take().unwrap();
        assert_eq!(visible.root.id, 2);
        let replay = q.take().unwrap();
        assert_eq!(replay.root.id, 3);
        assert_eq!(replay.events.len(), 1);
        assert!(q.take().is_none());
    }
}
