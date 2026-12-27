//! Review missing records without loading every path into the WebView.
use crate::{backup, db, err, kind};
use notify_debouncer_full::file_id::{FileId, get_file_id};
use rusqlite::{Connection, TransactionBehavior, functions::FunctionFlags, named_params};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const PAGE: usize = 50;
const STALE: &str = "missing_scope_changed";

pub fn register(conn: &Connection) -> rusqlite::Result<()> {
    conn.create_scalar_function("visible_missing", 1, FunctionFlags::SQLITE_UTF8, |ctx| {
        Ok(!kind::ignored_rel(ctx.get_raw(0).as_str()?, || false))
    })?;
    conn.create_scalar_function("matches_missing", 3, FunctionFlags::SQLITE_UTF8, |ctx| {
        let path = db::abs_path(ctx.get_raw(0).as_str()?, ctx.get_raw(1).as_str()?);
        Ok(path
            .to_string_lossy()
            .to_lowercase()
            .replace('\\', "/")
            .contains(ctx.get_raw(2).as_str()?))
    })
}

// One membership set avoids a scan of each relationship table per missing file.
const REVIEW: &str = "
WITH protected(id) AS (
  SELECT asset_id FROM asset_meta WHERE rating>0 OR note IS NOT NULL
  UNION ALL SELECT asset_id FROM asset_tags
  UNION ALL SELECT asset_id FROM tag_suggestions
  UNION ALL SELECT asset_id FROM ai_tags
  UNION ALL SELECT asset_id FROM sprite_sheets
  UNION ALL SELECT asset_id FROM collection_assets
  UNION ALL SELECT asset_id FROM pack_assets
  UNION ALL SELECT cover_id FROM packs WHERE cover_id IS NOT NULL
  UNION ALL SELECT asset_id FROM licenses WHERE asset_id IS NOT NULL
  UNION ALL SELECT document_id FROM licenses WHERE document_id IS NOT NULL
  UNION ALL SELECT asset_id FROM project_assets
  UNION ALL SELECT asset_id FROM export_receipts WHERE asset_id IS NOT NULL
  UNION ALL SELECT source_id FROM export_receipts
  UNION ALL SELECT keep_id FROM pending_duplicates
  UNION ALL SELECT remove_id FROM pending_duplicates
  UNION ALL SELECT json_extract(item.value,'$[0]') FROM ai_batches b,json_each(b.items) batch,json_each(batch.value) item WHERE b.done=0
)
SELECT a.id,a.root_id,r.path,a.missing_path,a.size,
       (a.favorite OR a.id IN (SELECT id FROM protected)) AS guarded
FROM assets a JOIN roots r ON a.root_id=r.id
WHERE a.missing_path IS NOT NULL AND visible_missing(a.missing_path)
  AND (:root IS NULL OR a.root_id=:root)
  AND (:needle='' OR matches_missing(r.path,a.missing_path,:needle))
  AND (:guard IS NULL OR guarded=:guard)
  AND (a.root_id,a.id)>(:last_root,:last_id)
  AND (:ids IS NULL OR (a.id IN (SELECT value FROM json_each(:ids))) != :all)
ORDER BY a.root_id,a.id LIMIT :limit";

#[derive(Default, Deserialize)]
pub struct Filter {
    root: Option<i64>,
    query: String,
    protected: Option<bool>,
}

#[derive(Deserialize)]
pub struct Selection {
    filter: Filter,
    revision: String,
    // When all matching rows are selected, IDs are the exceptions.
    all: bool,
    ids: Vec<i64>,
}

#[derive(Serialize)]
pub struct Page {
    rows: Vec<Record>,
    next: Option<(i64, i64)>,
    revision: String,
}

#[derive(Serialize)]
pub struct Record {
    id: i64,
    path: String,
    size: i64,
    protected: bool,
    #[serde(skip)]
    root: i64,
    #[serde(skip)]
    relative: String,
}

fn revision(conn: &Connection) -> rusqlite::Result<String> {
    let external: i64 = conn.pragma_query_value(None, "data_version", |r| r.get(0))?;
    Ok(format!("{}-{external}", conn.total_changes()))
}

fn records(
    conn: &Connection,
    filter: &Filter,
    after: Option<(i64, i64)>,
    selection: Option<&Selection>,
) -> rusqlite::Result<Vec<Record>> {
    let (last_root, last_id) = after.unwrap_or((0, 0));
    let ids = selection
        .filter(|s| !s.all || !s.ids.is_empty())
        .map(|s| serde_json::json!(s.ids).to_string());
    let limit = if selection.is_some() { -1 } else { PAGE as i64 + 1 };
    conn.prepare_cached(REVIEW)?
        .query_map(
            named_params! {
                ":root":filter.root, ":needle":filter.query.trim().to_lowercase().replace('\\',"/"),
                ":guard":filter.protected, ":last_root":last_root, ":last_id":last_id,
                ":ids":ids, ":all":selection.is_some_and(|s|s.all), ":limit":limit
            },
            |row| {
                let relative: String = row.get(3)?;
                let path = if selection.is_some() {
                    String::new()
                } else {
                    db::abs_path(&row.get::<_, String>(2)?, &relative).display().to_string()
                };
                Ok(Record {
                    id: row.get(0)?,
                    root: row.get(1)?,
                    path,
                    relative,
                    size: row.get(4)?,
                    protected: row.get(5)?,
                })
            },
        )?
        .collect()
}

pub fn page(conn: &Connection, filter: Filter, after: Option<(i64, i64)>) -> rusqlite::Result<Page> {
    let revision = revision(conn)?;
    let mut rows = records(conn, &filter, after, None)?;
    let next = (rows.len() > PAGE).then(|| (rows[PAGE - 1].root, rows[PAGE - 1].id));
    rows.truncate(PAGE);
    Ok(Page { rows, next, revision })
}

#[derive(Default)]
pub struct Maintenance {
    count: Mutex<Option<(String, usize)>>,
    pub complete: Mutex<HashMap<i64, FileId>>,
    pending: Mutex<Option<Plan>>,
}

#[derive(Default, Serialize, PartialEq, Debug)]
pub struct Summary {
    selected: usize,
    eligible: usize,
    protected: usize,
    unavailable: usize,
}

#[derive(Serialize)]
pub struct Preview {
    token: String,
    #[serde(flatten)]
    summary: Summary,
}

struct Plan {
    token: String,
    selection: Selection,
    eligible: Vec<i64>,
}

#[derive(Serialize)]
pub struct Outcome {
    removed: usize,
    backup: PathBuf,
}

pub fn identity(root: &Path) -> Option<FileId> {
    get_file_id(root).ok()
}

// NotFound is useful only below a readable, previously scanned root. Never
// follow a broken link, escape a root, or interpret access errors as deletion.
fn absent(root: &Path, relative: &str, missing_dirs: &mut HashSet<PathBuf>) -> bool {
    if relative
        .split('/')
        .any(|part| part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':']))
    {
        return false;
    }
    let mut path = root.to_path_buf();
    let mut parts = relative.split('/').peekable();
    while let Some(part) = parts.next() {
        path.push(part);
        if missing_dirs.contains(&path) {
            return true;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.is_dir() && !meta.is_symlink() => (),
            Ok(_) => return false,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Only reuse negative directory lookups within this one pass.
                if parts.peek().is_some() {
                    missing_dirs.insert(path);
                }
                return true;
            }
            Err(_) => return false,
        }
    }
    false
}

struct Scope {
    rows: Vec<Record>,
    roots: Vec<db::Root>,
    complete: HashMap<i64, FileId>,
}

impl Scope {
    fn inspect(&self) -> (Summary, Vec<i64>) {
        let mut summary = Summary {
            selected: self.rows.len(),
            ..Summary::default()
        };
        let mut eligible = Vec::new();
        for root in &self.roots {
            let start = self.rows.partition_point(|r| r.root < root.id);
            let end = self.rows.partition_point(|r| r.root <= root.id);
            if start == end {
                continue;
            }
            let mut missing_dirs = HashSet::new();
            let path = Path::new(&root.path);
            let ready = || {
                self.complete
                    .get(&root.id)
                    .is_some_and(|id| identity(path).as_ref() == Some(id))
                    && std::fs::read_dir(path).is_ok_and(|mut dir| matches!(dir.next(), Some(Ok(_))))
            };
            let online = ready();
            let before = eligible.len();
            for row in &self.rows[start..end] {
                if row.protected {
                    summary.protected += 1;
                } else if online && absent(path, &row.relative, &mut missing_dirs) {
                    eligible.push(row.id);
                }
            }
            if online && !ready() {
                eligible.truncate(before);
            }
        }
        summary.eligible = eligible.len();
        summary.unavailable = summary.selected - summary.eligible - summary.protected;
        (summary, eligible)
    }
}

impl Maintenance {
    pub fn count(&self, conn: &Connection) -> rusqlite::Result<usize> {
        let rev = revision(conn)?;
        let mut cache = self.count.lock().unwrap();
        if let Some((previous, n)) = &*cache
            && previous == &rev
        {
            return Ok(*n);
        }
        let n = conn.query_row(
            "SELECT count(*) FROM assets WHERE missing_path IS NOT NULL AND visible_missing(missing_path)",
            [],
            |r| r.get::<_, i64>(0),
        )?;
        let n = n as usize;
        *cache = Some((rev, n));
        Ok(n)
    }

    fn scope(&self, conn: &Connection, scanning: &HashSet<i64>, s: &Selection) -> Result<Scope, String> {
        if revision(conn).map_err(err)? != s.revision {
            return Err(STALE.into());
        }
        let mut complete = self.complete.lock().unwrap().clone();
        complete.retain(|id, _| !scanning.contains(id));
        let rows = records(conn, &s.filter, None, Some(s)).map_err(err)?;
        if !s.all && rows.len() != s.ids.len() {
            return Err(STALE.into());
        }
        Ok(Scope {
            rows,
            roots: db::roots(conn).map_err(err)?,
            complete,
        })
    }

    pub fn preview(
        &self,
        db: &Mutex<Connection>,
        scanning: &Mutex<HashSet<i64>>,
        selection: Selection,
    ) -> Result<Preview, String> {
        let (scope, token) = {
            let conn = db.lock().unwrap();
            let scope = self.scope(&conn, &scanning.lock().unwrap(), &selection)?;
            let token: String = conn
                .query_row("SELECT hex(randomblob(16))", [], |r| r.get(0))
                .map_err(err)?;
            (scope, token)
        };
        let (summary, eligible) = scope.inspect();
        *self.pending.lock().unwrap() = Some(Plan {
            token: token.clone(),
            selection,
            eligible,
        });
        Ok(Preview { token, summary })
    }

    pub fn cancel(&self, token: &str) {
        let mut pending = self.pending.lock().unwrap();
        if pending.as_ref().is_some_and(|p| p.token == token) {
            *pending = None;
        }
    }

    pub fn apply(
        &self,
        db: &Mutex<Connection>,
        scanning: &Mutex<HashSet<i64>>,
        token: &str,
        data: &Path,
    ) -> Result<Outcome, String> {
        let plan = self
            .pending
            .lock()
            .unwrap()
            .take_if(|p| p.token == token)
            .ok_or(STALE)?;
        if plan.eligible.is_empty() || revision(&db.lock().unwrap()).map_err(err)? != plan.selection.revision {
            return Err(STALE.into());
        }
        let backup = backup::before_cleanup(&data.join("asset-den.db"), &data.join("backups"))?;
        let mut conn = db.lock().unwrap();
        let scans = scanning.lock().unwrap();
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(err)?;
        let scope = self.scope(&tx, &scans, &plan.selection)?;
        let (_, eligible) = scope.inspect();
        if eligible != plan.eligible || data.join("restore.db").try_exists().map_err(err)? {
            return Err(STALE.into());
        }
        let removed = tx
            .execute(
                "DELETE FROM assets WHERE missing_path IS NOT NULL AND id IN (SELECT value FROM json_each(?1))",
                [serde_json::json!(eligible).to_string()],
            )
            .map_err(err)?;
        // Cascades can take time on a large selection. Check the filesystem
        // again with a fresh cache while the deletion can still be rolled back.
        if removed != eligible.len() || scope.inspect().1 != eligible {
            return Err(STALE.into());
        }
        tx.commit().map_err(err)?;
        Ok(Outcome { removed, backup })
    }
}

#[cfg(test)]
mod tests;
