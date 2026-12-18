//! Folder recovery is an explicit old-prefix → new-prefix mapping. Never search by basename.
//! Keep the preview in Rust so the webview can select rows but cannot substitute other targets.
use super::{FileInfo, Missing, adopt, list, protected};
use crate::{db, db::Root, dupes, err, kind, path_key, scan};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg(test)]
mod tests;

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Status {
    Matched,
    Verified,
    NotFound,
    Different,
    Protected,
    Ambiguous,
    Changed,
    Unavailable,
}

#[derive(Serialize)]
struct Row {
    id: i64,
    status: Status,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Preview {
    pub ticket: u64,
    pub directory: String,
    pub adds_root: bool,
    rows: Vec<Row>,
}

struct Destination {
    directory: PathBuf,
    base: PathBuf,
    root: Option<Root>,
}

#[derive(PartialEq, Eq)]
enum Target {
    New,
    Indexed { id: i64, stamp: i64 },
    Skip(Status),
}

struct Candidate {
    source: Missing,
    rel: String,
    file: FileInfo,
    target: Target,
    digest: Option<String>,
}

pub struct Plan {
    ticket: u64,
    destination: Destination,
    files: Vec<Candidate>,
}

/// At most one outstanding preview for the library window. A newer preview invalidates the old ticket.
#[derive(Default)]
pub struct Pending {
    generation: AtomicU64,
    plan: Mutex<Option<Plan>>,
}

impl Pending {
    pub fn clear(&self) -> u64 {
        let mut slot = self.plan.lock().unwrap();
        *slot = None;
        self.generation.fetch_add(1, Ordering::Relaxed) + 1
    }

    pub fn replace(&self, plan: Plan) -> Result<(), String> {
        let mut slot = self.plan.lock().unwrap();
        if plan.ticket != self.generation.load(Ordering::Relaxed) {
            return Err(stale());
        }
        *slot = Some(plan);
        Ok(())
    }

    pub fn take(&self, ticket: u64) -> Result<Plan, String> {
        self.plan
            .lock()
            .unwrap()
            .take_if(|p| p.ticket == ticket)
            .ok_or_else(stale)
    }
}

pub struct Applied {
    pub count: usize,
    pub touched: Vec<i64>,
    pub scan: Option<Root>,
    pub added: bool,
}

fn stale() -> String {
    "The recovery preview is out of date. Preview the folder again.".into()
}

#[cfg(windows)]
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    dunce::canonicalize(path)
}

#[cfg(not(windows))]
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    path.canonicalize()
}

fn destination(roots: &[Root], path: &Path) -> Result<Destination, String> {
    if !path.is_absolute() || !path.is_dir() {
        return Err(format!("{} is not a folder.", path.display()));
    }
    let directory = canonical(path).map_err(err)?;
    for root in roots {
        let base = canonical(Path::new(&root.path)).unwrap_or_else(|_| PathBuf::from(&root.path));
        if directory.starts_with(&base) {
            return Ok(Destination {
                directory,
                base,
                root: Some(root.clone()),
            });
        }
        if base.starts_with(&directory) {
            return Err(format!(
                "{} overlaps a folder that's already in the library ({}).",
                directory.display(),
                root.path
            ));
        }
    }
    Ok(Destination {
        base: directory.clone(),
        directory,
        root: None,
    })
}

fn suffix<'a>(rel: &'a str, folder: &str) -> Option<&'a str> {
    let tail = if folder.is_empty() {
        rel
    } else {
        rel.strip_prefix(folder)?.strip_prefix('/')?
    };
    if tail.is_empty()
        || tail.split('/').any(|s| {
            s.is_empty() || !matches!(Path::new(s).components().next(), Some(Component::Normal(part)) if part == s)
        })
    {
        return None;
    }
    Some(tail)
}

/// Do not follow shortcuts out of the selected directory, even if a folder was swapped after preview.
fn inspect(base: &Path, path: &Path) -> Result<(PathBuf, FileInfo), Status> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => Status::NotFound,
        _ => Status::Unavailable,
    })?;
    let real = canonical(path).map_err(|_| Status::Unavailable)?;
    if !meta.is_file()
        || !real.starts_with(base)
        || path_key(&real.to_string_lossy()) != path_key(&path.to_string_lossy())
    {
        return Err(Status::Unavailable);
    }
    let mut info = FileInfo::from_metadata(&meta);
    info.identify(&real);
    Ok((real, info))
}

/// Use the name on disk to locate the indexed row, including on case-insensitive volumes.
fn target(conn: &Connection, root: i64, rel: &str, info: &FileInfo) -> rusqlite::Result<Target> {
    let found = conn
        .prepare_cached(
            "SELECT id, cache_stamp, size=?3 AND mtime=?4 AND file_identity IS ?5 AND created_ns IS ?6
         FROM available_assets WHERE root_id=?1 AND rel_path=?2",
        )?
        .query_row(
            params![root, rel, info.size, info.mtime, info.identity, info.created_ns],
            |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, bool>(2)?)),
        )
        .optional()?;
    match found {
        None => Ok(Target::New),
        Some((_, _, false)) => Ok(Target::Skip(Status::Changed)),
        Some((id, _, _)) if protected(conn, id)? => Ok(Target::Skip(Status::Protected)),
        Some((id, stamp, _)) => Ok(Target::Indexed { id, stamp }),
    }
}

fn digest_matches(path: &Path, expected: Option<&str>) -> bool {
    expected.is_none_or(|hash| dupes::hash_file(path).is_ok_and(|actual| actual == hash))
}

/// Include ignored records in the collision check. A selection filter cannot disambiguate two
/// historical versions of the same file, and a second loss may occur after the preview.
fn collisions<'a>(files: impl Iterator<Item = &'a Missing>) -> HashSet<(i64, PathBuf)> {
    let mut seen = HashSet::new();
    let mut repeated = HashSet::new();
    for file in files {
        let key = (file.root_id, path_key(&file.rel_path));
        if !seen.insert(key.clone()) {
            repeated.insert(key);
        }
    }
    repeated
}

fn compare(
    db: &Mutex<Connection>,
    dest: &Destination,
    source: Missing,
    path: &Path,
    files: &mut Vec<Candidate>,
) -> Result<Status, String> {
    let (real, file) = match inspect(&dest.directory, path) {
        Err(status) => return Ok(status),
        Ok(found) => found,
    };
    if file.size != source.size {
        return Ok(Status::Different);
    }
    let Some(rel) = scan::rel_of(&dest.base, &real) else {
        return Ok(Status::Unavailable);
    };
    let (target, digest) = {
        let conn = db.lock().unwrap();
        let target = match &dest.root {
            Some(root) => target(&conn, root.id, &rel, &file).map_err(err)?,
            None => Target::New,
        };
        if let Target::Skip(status) = target {
            return Ok(status);
        }
        let Some(digest) = conn
            .prepare_cached("SELECT hash FROM assets WHERE id=?1 AND missing_path IS NOT NULL")
            .map_err(err)?
            .query_row([source.id], |r| r.get::<_, Option<String>>(0))
            .optional()
            .map_err(err)?
        else {
            return Ok(Status::Changed);
        };
        (target, digest)
    };
    if !digest_matches(&real, digest.as_deref()) {
        return Ok(Status::Different);
    }
    let status = if digest.is_some() {
        Status::Verified
    } else {
        Status::Matched
    };
    files.push(Candidate {
        source,
        rel,
        file,
        target,
        digest,
    });
    Ok(status)
}

pub fn preview(
    db: &Mutex<Connection>,
    pending: &Pending,
    root_id: i64,
    folder: &str,
    directory: &Path,
    requested: Vec<Missing>,
) -> Result<(Preview, Plan), String> {
    let ticket = pending.clear();
    let (roots, current) = {
        let conn = db.lock().unwrap();
        (db::roots(&conn).map_err(err)?, list(&conn).map_err(err)?)
    };
    let dest = destination(&roots, directory)?;
    let duplicates = collisions(current.iter());
    let mut by_id: HashMap<_, _> = current
        .into_iter()
        .filter(|r| r.root_id == root_id)
        .map(|r| (r.id, r))
        .collect();
    let mut rows = Vec::with_capacity(requested.len());
    let mut files = Vec::new();
    for source in requested {
        if pending.generation.load(Ordering::Relaxed) != ticket {
            return Err(stale());
        }
        let id = source.id;
        let status = if by_id.remove(&id).as_ref() != Some(&source) {
            Status::Changed
        } else if duplicates.contains(&(root_id, path_key(&source.rel_path))) {
            Status::Ambiguous
        } else {
            let suffix = suffix(&source.rel_path, folder).ok_or_else(stale)?;
            let path = dest.directory.join(suffix);
            compare(db, &dest, source, &path, &mut files)?
        };
        rows.push(Row { id, status });
    }
    let preview = Preview {
        ticket,
        directory: dest.directory.display().to_string(),
        adds_root: dest.root.is_none(),
        rows,
    };
    Ok((
        preview,
        Plan {
            ticket,
            destination: dest,
            files,
        },
    ))
}

/// A file not yet indexed gets the original row directly. A catch-up scan reads dimensions
/// and audio headers, and indexes the rest of a newly admitted root.
fn attach(tx: &Connection, root: i64, item: &Candidate) -> Result<(), String> {
    let f = &item.file;
    let name = item.rel.rsplit('/').next().unwrap();
    let ext = scan::ext_of(name);
    let n = tx
        .execute(
            "UPDATE assets SET root_id=?2,rel_path=?3,name=?4,ext=?5,kind=?6,size=?7,mtime=?8,
         file_identity=?9,created_ns=?10,seen=?11,width=NULL,height=NULL,
         missing_path=NULL,missing_ignored=0,replacement=-1-(random() & 4503599627370495)
         WHERE id=?1 AND missing_path IS NOT NULL",
            params![
                item.source.id,
                root,
                item.rel,
                name,
                ext,
                kind::kind_of(&ext),
                f.size,
                f.mtime,
                f.identity,
                f.created_ns,
                scan::seen_now()
            ],
        )
        .map_err(err)?;
    if n != 1 {
        return Err(stale());
    }
    scan::clear_derived(tx, item.source.id).map_err(err)
}

impl Plan {
    pub fn new_root(&self) -> Option<String> {
        self.destination
            .root
            .is_none()
            .then(|| self.destination.directory.display().to_string())
    }

    pub fn apply(
        self,
        db: &Mutex<Connection>,
        ids: &[i64],
        notify: impl FnOnce(&Connection, &[i64]),
    ) -> Result<Applied, String> {
        let dest = self.destination;
        let roots = db::roots(&db.lock().unwrap()).map_err(err)?;
        let now = destination(&roots, &dest.directory)?;
        if now.directory != dest.directory
            || now.base != dest.base
            || now.root.as_ref().map(|r| (&r.path, r.id)) != dest.root.as_ref().map(|r| (&r.path, r.id))
        {
            return Err(stale());
        }
        // Potentially slow reads (especially digests on network shares) must not hold the library lock.
        let chosen: HashSet<_> = ids.iter().copied().collect();
        let mut files = Vec::new();
        for item in self.files.into_iter().filter(|i| chosen.contains(&i.source.id)) {
            let path = dest.base.join(&item.rel);
            if !kind::ignored_rel(&item.rel, || false)
                && inspect(&dest.directory, &path).is_ok_and(|(real, file)| real == path && file == item.file)
                && digest_matches(&path, item.digest.as_deref())
            {
                files.push(item);
            }
        }
        let mut conn = db.lock().unwrap();
        let tx = conn.transaction().map_err(err)?;
        let roots = db::roots(&tx).map_err(err)?;
        let mut root = dest.root;
        if let Some(r) = &root {
            if !roots.iter().any(|now| now.id == r.id && now.path == r.path) {
                return Err(stale());
            }
        } else if roots
            .iter()
            .any(|r| crate::overlaps(&dest.directory.to_string_lossy(), &r.path))
        {
            return Err(stale());
        }
        let mut missing: HashMap<_, _> = list(&tx).map_err(err)?.into_iter().map(|r| (r.id, r)).collect();
        let duplicates = collisions(missing.values());
        let mut result = Applied {
            count: 0,
            touched: vec![],
            scan: None,
            added: false,
        };
        for item in files {
            let id = item.source.id;
            if missing.remove(&id).as_ref() != Some(&item.source)
                || duplicates.contains(&(item.source.root_id, path_key(&item.source.rel_path)))
            {
                continue;
            }
            let library = if let Some(r) = &root {
                r
            } else {
                let path = dest.directory.display().to_string();
                tx.execute("INSERT INTO roots(path) VALUES(?1)", [&path]).map_err(err)?;
                result.added = true;
                root.insert(Root {
                    id: tx.last_insert_rowid(),
                    path,
                    missing: false,
                })
            };
            let current = target(&tx, library.id, &item.rel, &item.file).map_err(err)?;
            if current != item.target {
                continue;
            }
            match current {
                Target::Indexed { id: other, .. } => {
                    adopt(&tx, id, other, &item.rel)?;
                    result.touched.push(other);
                }
                Target::New => {
                    attach(&tx, library.id, &item)?;
                    result.scan = Some(library.clone());
                }
                Target::Skip(_) => continue,
            }
            result.touched.push(id);
            result.count += 1;
        }
        tx.commit().map_err(err)?;
        if result.count > 0 {
            notify(&conn, &result.touched)
        }
        Ok(result)
    }
}
