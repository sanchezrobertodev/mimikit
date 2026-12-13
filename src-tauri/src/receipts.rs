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

pub struct Destination<'a> {
    dir: &'a Path,
    binding: Option<(i64, std::path::PathBuf)>,
}

impl<'a> Destination<'a> {
    /// Resolve aliases once per copy job, outside the library lock.
    pub fn new(dir: &'a Path, projects: &[crate::projects::Project]) -> Self {
        Self {
            dir,
            binding: crate::projects::workspace::binding(projects, dir),
        }
    }

    pub fn record(
        &self,
        conn: &Connection,
        source_id: i64,
        source: &str,
        rel: &Path,
        digest: &str,
    ) -> rusqlite::Result<()> {
        let (project, project_path) = self
            .binding
            .as_ref()
            .map(|(id, suffix)| (*id, suffix.join(rel).to_string_lossy().into_owned()))
            .unzip();
        conn.execute(
            "INSERT INTO export_receipts(asset_id,source_id,source_path,destination,relative_path,fingerprint,project_id,project_path)
            VALUES((SELECT id FROM assets WHERE id=?1),?1,?2,?3,?4,?5,?6,?7)",
            params![source_id,source,self.dir.to_string_lossy(),rel.to_string_lossy(),digest,project,project_path],
        )?;
        Ok(())
    }
}

#[cfg(test)]
pub fn record(
    conn: &Connection,
    source_id: i64,
    source: &str,
    dest: &Path,
    rel: &Path,
    digest: &str,
) -> rusqlite::Result<()> {
    Destination::new(dest, &crate::projects::list(conn)?).record(conn, source_id, source, rel, digest)
}

#[derive(Default, Clone)]
pub struct Jobs(Arc<Mutex<HashMap<String, Arc<AtomicBool>>>>);

pub struct Job {
    jobs: Jobs,
    token: Option<String>,
    pub cancel: Arc<AtomicBool>,
}

impl Drop for Job {
    fn drop(&mut self) {
        if let Some(key) = &self.token {
            self.jobs.0.lock().unwrap().remove(key);
        }
    }
}

impl Jobs {
    pub fn cancel(&self, token: &str) {
        if let Some(flag) = self.0.lock().unwrap().get(token) {
            flag.store(true, Ordering::Release);
        }
    }

    /// Register before queueing blocking work, even if every worker is busy.
    pub fn start(&self, token: Option<&str>) -> Result<Job, String> {
        let cancel = Arc::new(AtomicBool::new(false));
        if let Some(key) = token {
            let mut jobs = self.0.lock().unwrap();
            if jobs.contains_key(key) {
                return Err("This copy is already running.".into());
            }
            jobs.insert(key.into(), cancel.clone());
        }
        Ok(Job {
            jobs: self.clone(),
            token: token.map(str::to_owned),
            cancel,
        })
    }
}
