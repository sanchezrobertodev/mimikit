//! A receipt describes the bytes that actually reached a destination.
//! Keep the original source ID for history even if the live link disappears.
use rusqlite::{Connection, params};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
};

pub const SCHEMA: &str = "
CREATE TABLE export_receipts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  source_id INTEGER NOT NULL,
  source_path TEXT NOT NULL,
  destination TEXT NOT NULL,
  relative_path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  copied_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX receipt_asset ON export_receipts(asset_id);
CREATE INDEX receipt_destination ON export_receipts(destination,copied_at);
";

pub fn record(
    conn: &Connection,
    source_id: i64,
    source: &str,
    dest: &Path,
    rel: &Path,
    digest: &str,
) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO export_receipts(asset_id,source_id,source_path,destination,relative_path,fingerprint)
        VALUES((SELECT id FROM assets WHERE id=?1),?1,?2,?3,?4,?5)",
        params![source_id, source, dest.to_string_lossy(), rel.to_string_lossy(), digest],
    )?;
    Ok(())
}

#[derive(Default)]
pub struct Jobs(Mutex<HashMap<String, Arc<AtomicBool>>>);

impl Jobs {
    pub fn cancel(&self, token: &str) {
        if let Some(flag) = self.0.lock().unwrap().get(token) {
            flag.store(true, Ordering::Release);
        }
    }

    pub fn run<T>(&self, token: Option<&str>, f: impl FnOnce(&AtomicBool) -> Result<T, String>) -> Result<T, String> {
        let flag = Arc::new(AtomicBool::new(false));
        let Some(key) = token else { return f(&flag) };
        {
            let mut jobs = self.0.lock().unwrap();
            if jobs.contains_key(key) {
                return Err("This copy is already running.".into());
            }
            jobs.insert(key.into(), flag.clone());
        }
        let result = f(&flag);
        self.0.lock().unwrap().remove(key);
        result
    }
}
