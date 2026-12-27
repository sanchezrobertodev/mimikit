//! Preview and execution use the same planner. No destination paths come back from the UI.
mod dependencies;
use crate::db::Asset;
pub(crate) use dependencies::references;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};

#[derive(Serialize)]
pub struct Entry {
    id: i64,
    source: String,
    target: Option<PathBuf>,
    error: Option<String>,
    renamed: bool,
    size: i64,
    modified: Option<std::time::SystemTime>,
    required: bool,
    digest: Option<String>,
}

#[derive(Serialize)]
pub struct Plan {
    entries: Vec<Entry>,
    pub token: String,
    bundle: Option<Bundle>,
}

#[derive(Serialize)]
struct Bundle {
    folder: PathBuf,
    problems: Vec<String>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
pub struct ResultSummary {
    pub copied: usize,
    pub failed: Vec<String>,
    pub canceled: bool,
}

fn relative(a: &Asset, tree: bool, multi: bool) -> Result<PathBuf, String> {
    let path = Path::new(if tree { &a.rel_path } else { &a.name });
    if path.file_name().is_none() || path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err("Invalid relative path".into());
    }
    if tree && multi {
        let root = Path::new(&a.path)
            .ancestors()
            .nth(path.components().count())
            .and_then(Path::file_name)
            .unwrap_or_default()
            .to_string_lossy();
        Ok(PathBuf::from(format!("{} ({})", root, a.root_id)).join(path))
    } else {
        Ok(path.to_owned())
    }
}

// Check each folder before descending. A pre-existing link must never redirect writes outside the destination.
fn parents(dest: &Path, rel: &Path, create: bool) -> io::Result<()> {
    let mut dir = dest.to_owned();
    for part in rel.parent().unwrap().components() {
        dir.push(part);
        if create
            && let Err(e) = fs::create_dir(&dir)
            && e.kind() != io::ErrorKind::AlreadyExists
        {
            return Err(e);
        }
        match fs::symlink_metadata(&dir) {
            Ok(meta) if meta.is_dir() && !meta.is_symlink() => (),
            Ok(_) => return Err(io::Error::other(format!("Invalid folder: {}", dir.display()))),
            Err(e) if !create && e.kind() == io::ErrorKind::NotFound => break,
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

pub fn plan(files: &[Asset], ids: &[i64], dest: &Path, tree: bool) -> Result<Plan, String> {
    build(files, ids, dest, tree, None)
}

pub fn model_plan(db: &std::sync::Mutex<rusqlite::Connection>, ids: &[i64], dest: &Path) -> Result<Plan, String> {
    let resolved = dependencies::resolve(db, ids)?;
    let all = resolved.files.iter().map(|a| a.id).collect::<Vec<_>>();
    // Reserve a fresh enclosing folder. Renaming a texture itself breaks the model.
    let folder = crate::free_path(dest, "Mimikit export")
        .file_name()
        .ok_or("Missing folder name")?
        .to_owned();
    let mut plan = build(&resolved.files, &all, dest, true, Some(Path::new(&folder)))?;
    let selected: HashSet<_> = ids.iter().copied().collect();
    for entry in &mut plan.entries {
        entry.required = !selected.contains(&entry.id);
        if entry.target.is_some() {
            entry.digest = Some(match resolved.digests.get(&entry.id) {
                Some(hash) => hash.clone(),
                None => crate::dupes::hash_file(Path::new(&entry.source)).map_err(crate::err)?,
            });
        }
    }
    plan.bundle = Some(Bundle {
        folder: folder.into(),
        problems: resolved.problems,
        warnings: resolved.warnings,
    });
    plan.token = blake3::hash(&serde_json::to_vec(&(dest, &plan.entries, &plan.bundle)).map_err(crate::err)?)
        .to_hex()
        .to_string();
    Ok(plan)
}

fn build(files: &[Asset], ids: &[i64], dest: &Path, tree: bool, folder: Option<&Path>) -> Result<Plan, String> {
    if !dest.is_dir() {
        return Err(format!("{} is not a folder.", dest.display()));
    }
    let by_id: HashMap<_, _> = files.iter().map(|a| (a.id, a)).collect();
    let multi = files.iter().any(|a| a.root_id != files[0].root_id);
    let mut used = HashSet::new();
    let mut next = HashMap::new();
    let mut entries = Vec::new();
    for id in ids {
        let mut row = Entry {
            id: *id,
            source: format!("#{id}"),
            size: 0,
            target: None,
            error: None,
            renamed: false,
            modified: None,
            required: false,
            digest: None,
        };
        let mut choose = || -> Result<PathBuf, String> {
            let a = by_id.get(id).ok_or("Asset no longer indexed")?;
            row.source = a.path.clone();
            row.size = a.size;
            let meta = fs::metadata(&a.path).map_err(crate::err)?;
            row.modified = meta.modified().ok();
            let modified = row.modified.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
            if !meta.is_file()
                || meta.len() != a.size as u64
                || modified.is_none_or(|d| d.as_millis() as i64 != a.mtime)
            {
                return Err("Source changed or missing".into());
            }
            let original = relative(a, tree, multi)?;
            if let Some(folder) = folder {
                let rel = folder.join(original);
                if !used.insert(rel.to_string_lossy().to_lowercase()) {
                    return Err("Conflicting model paths".into());
                }
                return Ok(rel);
            }
            parents(dest, &original, false).map_err(crate::err)?;
            let suffix = next.entry(original.clone()).or_insert(0usize);
            let stem = original.file_stem().unwrap_or_default().to_string_lossy();
            let ext = original
                .extension()
                .map(|e| format!(".{}", e.to_string_lossy()))
                .unwrap_or_default();
            loop {
                *suffix += 1;
                let rel = if *suffix == 1 {
                    original.clone()
                } else {
                    original.with_file_name(format!("{stem} ({suffix}){ext}"))
                };
                if !used.insert(rel.to_string_lossy().to_lowercase()) {
                    continue;
                }
                match fs::symlink_metadata(dest.join(&rel)) {
                    Ok(_) => continue,
                    Err(e) if e.kind() == io::ErrorKind::NotFound => {
                        row.renamed = rel != original;
                        return Ok(rel);
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
        };
        match choose() {
            Ok(rel) => row.target = Some(rel),
            Err(e) => row.error = Some(e),
        }
        entries.push(row);
    }
    let token = blake3::hash(&serde_json::to_vec(&(dest, tree, &entries)).map_err(crate::err)?)
        .to_hex()
        .to_string();
    Ok(Plan {
        entries,
        token,
        bundle: None,
    })
}

fn transfer(input: &mut impl Read, output: &mut impl Write, cancel: &AtomicBool) -> io::Result<(u64, String)> {
    let mut hash = blake3::Hasher::new();
    let mut buf = vec![0; 128 * 1024];
    let mut size = 0;
    loop {
        if cancel.load(Ordering::Acquire) {
            return Err(io::Error::other("Copy canceled"));
        }
        let n = match input.read(&mut buf) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if n == 0 {
            break;
        }
        output.write_all(&buf[..n])?;
        hash.update(&buf[..n]);
        size += n as u64;
    }
    output.flush()?;
    Ok((size, hash.finalize().to_hex().to_string()))
}

fn copy_one(dest: &Path, row: &Entry, rel: &Path, cancel: &AtomicBool) -> io::Result<String> {
    let mut src = File::open(&row.source)?;
    parents(dest, rel, true)?;
    let path = dest.join(rel);
    let mut out = File::create_new(&path)?;
    let result = transfer(&mut src, &mut out, cancel).and_then(|(n, digest)| {
        if n != row.size as u64
            || src.metadata()?.modified().ok() != row.modified
            || row.digest.as_ref().is_some_and(|hash| hash != &digest)
        {
            return Err(io::Error::other("Source changed during copy"));
        }
        out.sync_all()?;
        Ok(digest)
    });
    if result.is_err() {
        drop(out);
        fs::remove_file(path)?;
    }
    result
}

#[cfg(test)]
pub fn execute(
    plan: Plan,
    dest: &Path,
    token: Option<String>,
    credits: Option<String>,
) -> Result<ResultSummary, String> {
    execute_job(
        plan,
        dest,
        token,
        credits,
        &Mutex::new(crate::db::open_memory()),
        &AtomicBool::new(false),
    )
}

pub fn execute_job(
    plan: Plan,
    dest: &Path,
    token: Option<String>,
    credits: Option<String>,
    db: &Mutex<rusqlite::Connection>,
    cancel: &AtomicBool,
) -> Result<ResultSummary, String> {
    if token.as_ref().is_some_and(|t| t != &plan.token) {
        return Err("Copy plan changed".into());
    }
    if cancel.load(Ordering::Acquire) {
        return Ok(ResultSummary {
            copied: 0,
            failed: vec![],
            canceled: true,
        });
    }
    let projects = crate::projects::list(&db.lock().unwrap()).map_err(crate::err)?;
    let destination = crate::receipts::Destination::new(dest, &projects);
    if let Some(bundle) = &plan.bundle {
        if token.is_none()
            || !bundle.problems.is_empty()
            || plan.entries.is_empty()
            || plan.entries.iter().any(|e| e.error.is_some())
        {
            return Err("Resolve model dependencies and confirm the preview first.".into());
        }
        fs::create_dir(dest.join(&bundle.folder)).map_err(crate::err)?;
    }
    let mut result = ResultSummary {
        copied: 0,
        failed: vec![],
        canceled: false,
    };
    for row in plan.entries {
        if cancel.load(Ordering::Acquire) {
            result.canceled = true;
            break;
        }
        let Some(rel) = &row.target else {
            result.failed.push(format!("{}: {}", row.source, row.error.unwrap()));
            continue;
        };
        match copy_one(dest, &row, rel, cancel) {
            Ok(digest) => {
                result.copied += 1;
                if let Err(e) = destination.record(&db.lock().unwrap(), row.id, &row.source, rel, &digest) {
                    result
                        .failed
                        .push(format!("{}: copied, but receipt failed: {e}", row.source));
                }
            }
            Err(_) if cancel.load(Ordering::Acquire) => {
                result.canceled = true;
                break;
            }
            Err(e) => result.failed.push(format!("{}: {e}", row.source)),
        }
    }
    if !result.canceled
        && result.failed.is_empty()
        && let (Some(bundle), Some(contents)) = (plan.bundle, credits)
    {
        let write = parents(dest, &bundle.folder.join("CREDITS.md"), false)
            .map_err(crate::err)
            .and_then(|()| crate::rights::write(&dest.join(bundle.folder), true, &contents));
        if let Err(e) = write {
            result.failed.push(format!("CREDITS.md: {e}"));
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use std::sync::Mutex;

    fn fixture(root: &Path, files: &[(&str, &str)]) -> Mutex<rusqlite::Connection> {
        for (rel, contents) in files {
            let path = root.join(rel);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }
        let mut conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.display().to_string()])
            .unwrap();
        crate::scan::tests::scan(&mut conn, 1, root);
        Mutex::new(conn)
    }

    fn id(db: &Mutex<rusqlite::Connection>, rel: &str) -> i64 {
        db.lock()
            .unwrap()
            .query_row("SELECT id FROM assets WHERE rel_path=?1", [rel], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn models_share_a_texture_and_keep_relative_references_after_sources_go_offline() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("art");
        let dest = tmp.path().join("game");
        fs::create_dir_all(dest.join("Mimikit export")).unwrap();
        fs::write(dest.join("Mimikit export/original"), "unchanged").unwrap();
        let db = fixture(
            &root,
            &[
                (
                    "models/box.gltf",
                    r#"{"asset":{"version":"2.0"},"buffers":[{"uri":"box.bin"},{"uri":"data:application/octet-stream;base64,YQ=="}],"images":[{"uri":"../textures/red%20box.png"},{"bufferView":1}]}"#,
                ),
                ("models/box.bin", "geometry"),
                ("models/crate.obj", "mtllib mats/red box.mtl\r\nmtllib second.mtl\n"),
                ("models/mats/red box.mtl", "map_Kd -s 1 1 1 ../../textures/red box.png"),
                ("models/second.mtl", "bump -bm 0.5 ..\\textures\\red box.png"),
                ("textures/red box.png", "pixels"),
                ("unused.txt", "skip"),
            ],
        );
        let ids = [id(&db, "models/box.gltf"), id(&db, "models/crate.obj")];
        let plan = model_plan(&db, &ids, &dest).unwrap();
        assert!(plan.bundle.as_ref().unwrap().problems.is_empty());
        assert_eq!(plan.entries.iter().filter(|e| e.required).count(), 4);
        let token = plan.token;
        let done = execute(
            model_plan(&db, &ids, &dest).unwrap(),
            &dest,
            Some(token),
            Some("# Credits".into()),
        )
        .unwrap();
        assert_eq!(done.failed, Vec::<String>::new());
        assert_eq!(done.copied, 6);
        fs::rename(&root, tmp.path().join("offline")).unwrap();
        let exported = dest.join("Mimikit export (2)");
        let model: serde_json::Value =
            serde_json::from_slice(&fs::read(exported.join("models/box.gltf")).unwrap()).unwrap();
        assert_eq!(
            fs::read_to_string(
                exported
                    .join("models")
                    .join(model["buffers"][0]["uri"].as_str().unwrap())
            )
            .unwrap(),
            "geometry"
        );
        assert_eq!(
            fs::read_to_string(exported.join("models/mats/../../textures/red box.png")).unwrap(),
            "pixels"
        );
        assert_eq!(fs::read_to_string(exported.join("CREDITS.md")).unwrap(), "# Credits");
        assert!(exported.join("models/mats/red box.mtl").exists());
        assert!(!exported.join("unused.txt").exists());
        assert_eq!(
            fs::read_to_string(dest.join("Mimikit export/original")).unwrap(),
            "unchanged"
        );
    }

    #[test]
    fn no_export_for_missing_or_escaped_references_and_skip_network() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("art");
        let db = fixture(
            &root,
            &[(
                "a.gltf",
                r#"{"images":[{"uri":"%2e%2e/secret.png"},{"uri":"https://example.invalid/remote.jpg"},{"uri":"C:/other/image.png"},{"uri":"missing.png"}]}"#,
            )],
        );
        let plan = model_plan(&db, &[id(&db, "a.gltf")], tmp.path()).unwrap();
        let bundle = plan.bundle.as_ref().unwrap();
        assert_eq!(bundle.problems.len(), 3);
        assert_eq!(bundle.warnings.len(), 1);
        let token = plan.token.clone();
        assert!(execute(plan, tmp.path(), Some(token), Some("# Credits".into())).is_err());
        assert!(!tmp.path().join("Mimikit export").exists());
    }

    #[test]
    fn same_stamp_dependency_replacement_invalidates_preview() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("art");
        let db = fixture(
            &root,
            &[("a.obj", "v 0 0 0"), ("a.mtl", "map_Kd t.png"), ("t.png", "abc")],
        );
        let ids = [id(&db, "a.obj")];
        let old = model_plan(&db, &ids, tmp.path()).unwrap();
        assert_eq!(old.entries.len(), 3);
        let path = root.join("t.png");
        let time = path.metadata().unwrap().modified().unwrap();
        fs::write(&path, "xyz").unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        let now = model_plan(&db, &ids, tmp.path()).unwrap();
        assert_ne!(now.token, old.token);
        assert!(execute(now, tmp.path(), Some(old.token), None).is_err());
        assert!(!tmp.path().join("Mimikit export").exists());
    }
}

#[cfg(test)]
mod receipt_tests {
    use super::*;
    use crate::{db, receipts};

    #[test]
    fn receipt_has_copied_digest_and_survives_deletion_and_backup() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.db");
        let src = dir.path().join("art");
        let dest = dir.path().join("exports");
        fs::create_dir_all(src.join("icons")).unwrap();
        fs::create_dir(&dest).unwrap();
        fs::write(src.join("icons/apple.txt"), "apple").unwrap();
        let mut conn = db::open(&path).unwrap();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [src.display().to_string()])
            .unwrap();
        crate::scan::tests::scan(&mut conn, 1, &src);
        let files = db::assets(&conn, None).unwrap();
        let db = Mutex::new(conn);
        let plan = plan(&files, &[1, 404], &dest, true).unwrap();
        let row = plan.entries.iter().find(|entry| entry.id == 1).unwrap();
        let target = row.target.as_ref().unwrap();
        assert!(copy_one(&dest, row, target, &AtomicBool::new(true)).is_err());
        assert!(!dest.join(target).exists());
        let summary = execute_job(plan, &dest, None, None, &db, &AtomicBool::new(false)).unwrap();
        assert_eq!(summary.copied, 1);
        assert_eq!(summary.failed.len(), 1);
        let conn = db.into_inner().unwrap();
        conn.execute("DELETE FROM assets", []).unwrap();
        let backup = crate::backup::backup_to(&path, dir.path()).unwrap();
        let restored = db::open(&backup).unwrap();
        let rows:i64=restored.query_row("SELECT count(*) FROM export_receipts WHERE asset_id IS NULL AND source_id=1 AND destination=?1 AND fingerprint=?2 AND copied_at>0",
            rusqlite::params![dest.to_string_lossy(),blake3::hash(b"apple").to_hex().to_string()],|r|r.get(0)).unwrap();
        assert_eq!(rows, 1);
        let rel: String = restored
            .query_row("SELECT relative_path FROM export_receipts", [], |r| r.get(0))
            .unwrap();
        assert_eq!(fs::read_to_string(dest.join(rel)).unwrap(), "apple");
    }

    #[test]
    fn canceled_or_failed_streams_stop_and_the_token_can_be_reused() {
        struct Full;
        impl Write for Full {
            fn write(&mut self, _: &[u8]) -> io::Result<usize> {
                Err(io::Error::other("disk full"))
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let jobs = receipts::Jobs::default();
        let queued = jobs.start(Some("job")).unwrap();
        assert!(jobs.start(Some("job")).is_err());
        jobs.cancel("job");
        std::thread::spawn(move || {
            let mut data = Vec::new();
            assert!(transfer(&mut &b"test"[..], &mut data, &queued.cancel).is_err());
            assert!(data.is_empty());
        })
        .join()
        .unwrap();
        let retry = jobs.start(Some("job")).unwrap();
        assert!(!retry.cancel.load(Ordering::Acquire));
        assert!(transfer(&mut &b"test"[..], &mut Full, &retry.cancel).is_err());
    }
}
