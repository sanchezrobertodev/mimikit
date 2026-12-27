//! Local opt-in diagnostics. Never include paths, query arguments or errors.
use rusqlite::Connection;
use std::fs::File;
use std::io::Write;
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

static LOG: LazyLock<Option<Mutex<File>>> = LazyLock::new(|| {
    let path = std::env::var_os("MIMIKIT_PERF_LOG")?;
    File::create_new(path).ok().map(Mutex::new)
});

pub struct Timer(Option<Instant>);

pub fn start() -> Timer {
    Timer(LOG.as_ref().map(|_| Instant::now()))
}

impl Timer {
    pub fn finish(self, name: &'static str, count: usize) {
        if let Some(start) = self.0 {
            record(name, start.elapsed().as_micros(), 0, count);
        }
    }
}

fn record(name: &'static str, elapsed: u128, wait: u128, count: usize) {
    if let Some(log) = LOG.as_ref()
        && let Ok(mut file) = log.lock()
    {
        let _ = writeln!(file, "{name} elapsed_us={elapsed} lock_wait_us={wait} count={count}");
    }
}

pub fn query<T>(
    db: &Mutex<Connection>,
    name: &'static str,
    read: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    let waiting = start();
    let conn = db.lock().unwrap();
    let work = start();
    let result = read(&conn);
    drop(conn);
    if let (Some(before), Some(acquired)) = (waiting.0, work.0) {
        record(name, acquired.elapsed().as_micros(), (acquired - before).as_micros(), 1);
    }
    result
}
