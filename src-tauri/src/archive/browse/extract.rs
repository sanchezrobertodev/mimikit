//! A one-shot, host-owned extraction plan tied to the current archive view.
use super::*;
use crate::archive::MAX_TOTAL;
use crate::{background, scan, storage};
use icu_normalizer::ComposingNormalizer;
use notify_debouncer_full::{
    DebouncedEvent,
    file_id::{FileId, get_file_id},
    notify::{Event, EventKind, event::CreateKind},
};
use std::{
    fs,
    io::{self, Write},
    time::Instant,
};

mod output;
#[cfg(test)]
mod tests;

const DEST: &str = "destination";
const SPACE: &str = "space";
const LIMIT: &str = "limit";
const FAILED: &str = "failed";
const MAX_FILES: usize = 512;
pub(super) static WORKER: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);

fn random() -> Result<String, String> {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).map_err(|_| FAILED)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

// Use portable names even on case-sensitive drives. Final publication also
// asks the actual filesystem for no-replace semantics.
fn key(name: &str) -> String {
    ComposingNormalizer::new_nfc()
        .normalize(&name.to_uppercase().to_lowercase())
        .into_owned()
}

fn valid(name: &str) -> bool {
    let stem = name.split('.').next().unwrap().trim_end().to_ascii_uppercase();
    !name.is_empty()
        && name.len() <= 255
        && !name.ends_with([' ', '.'])
        && !name.contains(['<', '>', ':', '"', '/', '\\', '|', '?', '*'])
        && !name.chars().any(char::is_control)
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        )
        && !stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

#[derive(Serialize, PartialEq, Debug, Clone)]
struct Row {
    ordinal: usize,
    path: String,
    size: u64,
    skip: Option<&'static str>,
}

#[derive(Serialize, Clone)]
pub(crate) struct Preview {
    token: String,
    rows: Vec<Row>,
    total: u64,
    available: u64,
}

type Folders = HashMap<PathBuf, FileId>;
pub(super) struct Plan {
    root: db::Root,
    dest: PathBuf,
    preview: Preview,
    folders: Folders,
}

fn directory(path: &Path) -> Result<FileId, String> {
    storage::directory(path).map_err(|_| DEST)?;
    get_file_id(path).map_err(|_| DEST.into())
}

fn destination(roots: Vec<db::Root>, dest: &Path) -> Result<db::Root, String> {
    let root = roots.into_iter().find(|r| dest.starts_with(&r.path)).ok_or(DEST)?;
    let path = Path::new(&root.path);
    if dest != path && scan::rel_of(path, dest).is_none() {
        return Err(DEST.into());
    }
    directory(dest)?;
    if !dest
        .canonicalize()
        .map_err(|_| DEST)?
        .starts_with(path.canonicalize().map_err(|_| DEST)?)
    {
        return Err(DEST.into());
    }
    Ok(root)
}

fn plan(zip: &Archive, ordinals: &[usize], dest: &Path, stop: &AtomicBool) -> Result<(Preview, Folders), String> {
    if ordinals.is_empty() || ordinals.len() > MAX_FILES {
        return Err(LIMIT.into());
    }
    let mut folders = Folders::from([(dest.to_owned(), directory(dest)?)]);
    let mut rows = Vec::new();
    // Collect just the keys we need. Even a large existing directory is read
    // once and unrelated names are never stored.
    let mut wanted = HashMap::<PathBuf, HashSet<String>>::new();
    for &ordinal in ordinals {
        let m = zip
            .members()
            .get(ordinal)
            .filter(|m| m.kind == Kind::File)
            .ok_or(INVALID)?;
        if m.name.len() > 4096 {
            return Err(INVALID.into());
        }
        let path = m.name.to_string();
        let safe = path.split('/').count() <= 32 && path.split('/').all(valid) && !kind::ignored_rel(&path, || false);
        if safe {
            let mut parent = dest.to_owned();
            for part in path.split('/') {
                wanted.entry(parent.clone()).or_default().insert(key(part));
                parent.push(part);
            }
        }
        rows.push(Row {
            ordinal,
            path,
            size: m.size,
            skip: (!safe).then_some("unsafe"),
        });
    }
    let mut existing = HashMap::<PathBuf, HashMap<String, String>>::new();
    let mut claimed = HashMap::<(PathBuf, String), (String, bool)>::new();
    let mut total = 0;
    for row in rows.iter_mut().filter(|r| r.skip.is_none()) {
        let mut parent = dest.to_owned();
        let mut parts = row.path.split('/').peekable();
        while let Some(part) = parts.next() {
            if stop.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            let dir = parts.peek().is_some();
            let k = key(part);
            let child = parent.join(part);
            let claim = (parent.clone(), k.clone());
            if let Some((prev, folder)) = claimed.get(&claim) {
                if !dir || !folder || prev != part {
                    row.skip = Some("conflict");
                    break;
                }
            } else {
                if folders.contains_key(&parent) {
                    if !existing.contains_key(&parent) {
                        let mut names = HashMap::new();
                        for entry in fs::read_dir(&parent).map_err(|_| DEST)? {
                            if stop.load(Ordering::Relaxed) {
                                return Err(CANCELLED.into());
                            }
                            let name = entry.map_err(|_| DEST)?.file_name().to_string_lossy().into_owned();
                            let folded = key(&name);
                            if wanted[&parent].contains(&folded) && names.insert(folded.clone(), name).is_some() {
                                names.insert(folded, String::new());
                            }
                        }
                        existing.insert(parent.clone(), names);
                    }
                    if let Some(actual) = existing[&parent].get(&k) {
                        if !dir || actual != part {
                            row.skip = Some("conflict");
                            break;
                        }
                        let Ok(id) = directory(&child) else {
                            row.skip = Some("unsafe");
                            break;
                        };
                        folders.insert(child.clone(), id);
                    } else if !matches!(child.symlink_metadata(), Err(e) if e.kind() == io::ErrorKind::NotFound) {
                        // An alternate filesystem spelling (including DOS short names).
                        row.skip = Some("conflict");
                        break;
                    }
                }
                claimed.insert(claim, (part.to_string(), dir));
            }
            parent = child;
        }
        if row.skip.is_none() {
            total += row.size;
        }
    }
    let available = storage::location::available(dest).map_err(|_| DEST)?;
    Ok((
        Preview {
            token: random()?,
            rows,
            total,
            available,
        },
        folders,
    ))
}

#[derive(Default, Serialize)]
pub(crate) struct Outcome {
    completed: Vec<usize>,
    error: Option<&'static str>,
    batch: Option<String>,
}

fn ready(preview: &Preview, free: u64) -> Result<(), &'static str> {
    if preview.total > MAX_TOTAL {
        return Err(LIMIT);
    }
    if preview.total > free {
        return Err(SPACE);
    }
    Ok(())
}

#[cfg(test)]
fn execute(opened: &Opened, plan: &mut Plan, stop: &AtomicBool, current: impl FnMut() -> bool) -> Outcome {
    transfer(opened, plan, stop, current, None, |file, bytes| file.write_all(bytes))
}

fn transfer(
    opened: &Opened,
    plan: &mut Plan,
    stop: &AtomicBool,
    mut current: impl FnMut() -> bool,
    journal: Option<&Mutex<rusqlite::Connection>>,
    mut write: impl FnMut(&mut fs::File, &[u8]) -> io::Result<()>,
) -> Outcome {
    let mut report = Outcome::default();
    for row in plan.preview.rows.iter().filter(|r| r.skip.is_none()) {
        let mut digest = journal.map(|_| blake3::Hasher::new());
        let result = (|| {
            if stop.load(Ordering::Relaxed) {
                return Err(CANCELLED);
            }
            if !current() {
                return Err(CHANGED);
            }
            let (parent, name) = row.path.rsplit_once('/').unwrap_or(("", &row.path));
            let dir = output::Directory::open(&plan.dest, parent, &mut plan.folders).map_err(|_| DEST)?;
            let mut temp = dir.create(&random().map_err(|_| FAILED)?).map_err(|_| FAILED)?;
            opened
                .zip
                .read_members(&[row.ordinal], stop, |_, bytes| {
                    write(&mut temp.file, bytes)?;
                    if let Some(h) = &mut digest {
                        h.update(bytes);
                    }
                    Ok(())
                })
                .and_then(|_| temp.file.sync_all())
                .map_err(|e| match e.kind() {
                    io::ErrorKind::StorageFull => SPACE,
                    io::ErrorKind::Interrupted => CANCELLED,
                    _ => FAILED,
                })?;
            if stop.load(Ordering::Relaxed) {
                return Err(CANCELLED);
            }
            if !current() || !dir.current(&plan.folders) {
                return Err(CHANGED);
            }
            if stop.load(Ordering::Relaxed) {
                return Err(CANCELLED);
            }
            temp.publish(name).map_err(|_| FAILED)?;
            Ok(())
        })();
        if let Err(error) = result {
            report.error = Some(error);
            break;
        }
        report.completed.push(row.ordinal);
        if let (Some(db), Some(h)) = (journal, digest) {
            if imports::record(
                db,
                &plan.preview.token,
                opened,
                &plan.root,
                &plan.dest,
                row.ordinal,
                h.finalize(),
            )
            .is_err()
            {
                report.error = Some("record");
                break;
            }
            report.batch = Some(plan.preview.token.clone());
        }
    }
    report
}

fn roots(state: &AppState) -> Result<Vec<db::Root>, String> {
    db::roots(&state.db.lock().unwrap()).map_err(err)
}

#[tauri::command]
pub(crate) async fn archive_plan(
    app: AppHandle,
    session: String,
    dest: PathBuf,
    ordinals: Vec<usize>,
) -> Result<Preview, String> {
    let _permit = WORKER.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (opened, stop) = state.archive_view.with(&session, |s| {
            s.plan = None;
            Ok((s.opened.clone().ok_or(CHANGED)?, s.stop.clone()))
        })?;
        opened.current(&state, &stop)?;
        if opened.identity.is_none() {
            return Err(CHANGED.into());
        }
        let root = destination(roots(&state)?, &dest)?;
        let (preview, folders) = plan(&opened.zip, &ordinals, &dest, &stop)?;
        state.archive_view.with(&session, |s| {
            s.plan = Some(Plan {
                root,
                dest,
                folders,
                preview: preview.clone(),
            });
            Ok(preview)
        })
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub(crate) async fn archive_extract(
    app: AppHandle,
    session: String,
    token: String,
    review: Option<bool>,
) -> Result<Outcome, String> {
    let job = app.state::<AppState>().copies.start(Some(&token))?;
    let _permit = WORKER.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let (opened, mut p) = state.archive_view.with(&session, |s| {
            let p = s.plan.take().filter(|p| p.preview.token == token).ok_or(CHANGED)?;
            s.requests.insert(token.clone(), job.cancel.clone());
            Ok((s.opened.clone().ok_or(CHANGED)?, p))
        })?;
        let result = confirm(&app, &state, &opened, &mut p, &job.cancel, review.unwrap_or(false));
        let _ = state.archive_view.with(&session, |s| {
            s.requests.remove(&token);
            Ok(())
        });
        result
    })
    .await
    .map_err(err)?
}

fn confirm(
    app: &AppHandle,
    state: &AppState,
    opened: &Opened,
    p: &mut Plan,
    stop: &AtomicBool,
    review: bool,
) -> Result<Outcome, String> {
    opened.current(state, stop)?;
    let root = destination(roots(state)?, &p.dest)?;
    if root.id != p.root.id || root.path != p.root.path {
        return Err(CHANGED.into());
    }
    let ordinals: Vec<_> = p.preview.rows.iter().map(|r| r.ordinal).collect();
    let (fresh, folders) = plan(&opened.zip, &ordinals, &p.dest, stop)?;
    if fresh.rows != p.preview.rows || folders != p.folders {
        return Err(CHANGED.into());
    }
    ready(&fresh, fresh.available)?;
    let outcome = transfer(
        opened,
        p,
        stop,
        || {
            opened.current(state, stop).is_ok()
                && db::root(&state.db.lock().unwrap(), root.id).is_ok_and(|r| r.path == root.path)
        },
        review.then_some(&state.db),
        |file, bytes| file.write_all(bytes),
    );
    if !outcome.completed.is_empty() {
        let events = outcome
            .completed
            .iter()
            .map(|&i| {
                let path = p.dest.join(opened.zip.members()[i].name.as_ref());
                DebouncedEvent::new(
                    Event::new(EventKind::Create(CreateKind::File)).add_path(path),
                    Instant::now(),
                )
            })
            .collect();
        background::enqueue(app, root, true, false, events);
    }
    Ok(outcome)
}
