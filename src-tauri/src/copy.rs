//! Preview and execution use the same planner. No destination paths come back from the UI.
use crate::db::Asset;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};

#[derive(Serialize)]
pub struct Entry {
    id: i64,
    source: String,
    target: Option<PathBuf>,
    error: Option<String>,
    renamed: bool,
    size: i64,
    modified: Option<std::time::SystemTime>,
}

#[derive(Serialize)]
pub struct Plan {
    entries: Vec<Entry>,
    pub token: String,
}

#[derive(Serialize)]
pub struct ResultSummary {
    pub copied: usize,
    pub failed: Vec<String>,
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
        };
        let mut choose = || -> Result<PathBuf, String> {
            let a = by_id.get(id).ok_or("Asset no longer indexed")?;
            row.source = a.path.clone();
            row.size = a.size;
            let meta = fs::metadata(&a.path).map_err(crate::err)?;
            row.modified = meta.modified().ok();
            if !meta.is_file() || meta.len() != a.size as u64 {
                return Err("Source changed or missing".into());
            }
            let original = relative(a, tree, multi)?;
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
    Ok(Plan { entries, token })
}

fn copy_one(dest: &Path, row: &Entry, rel: &Path) -> io::Result<()> {
    let mut src = File::open(&row.source)?;
    parents(dest, rel, true)?;
    let path = dest.join(rel);
    let mut out = File::create_new(&path)?;
    let result = io::copy(&mut src, &mut out).and_then(|n| {
        if n != row.size as u64 || src.metadata()?.modified().ok() != row.modified {
            return Err(io::Error::other("Source changed during copy"));
        }
        out.flush()
    });
    if result.is_err() {
        drop(out);
        fs::remove_file(path)?;
    }
    result
}

pub fn execute(plan: Plan, dest: &Path, token: Option<String>) -> Result<ResultSummary, String> {
    if token.is_some_and(|t| t != plan.token) {
        return Err("Copy plan changed".into());
    }
    let mut result = ResultSummary {
        copied: 0,
        failed: vec![],
    };
    for row in plan.entries {
        let r = match &row.target {
            Some(rel) => copy_one(dest, &row, rel).map_err(crate::err),
            None => Err(row.error.unwrap()),
        };
        match r {
            Ok(()) => result.copied += 1,
            Err(e) => result.failed.push(format!("{}: {e}", row.source)),
        }
    }
    Ok(result)
}
