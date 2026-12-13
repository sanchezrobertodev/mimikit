//! Resolve model references only inside the indexed source root. Parsing and
//! filesystem checks run on the copy worker, outside the library lock.
use crate::{
    db::{self, Asset},
    err,
};
use rusqlite::{Connection, OptionalExtension, params};
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};

const MAX_DOCUMENT: u64 = 64 * 1024 * 1024;

fn read_text(path: &Path) -> Result<(String, String), String> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .map_err(err)?
        .take(MAX_DOCUMENT + 1)
        .read_to_end(&mut bytes)
        .map_err(err)?;
    if bytes.len() as u64 > MAX_DOCUMENT {
        return Err("Model descriptor exceeds 64 MiB".into());
    }
    let digest = blake3::hash(&bytes).to_hex().to_string();
    let text = String::from_utf8(bytes).map_err(err)?;
    Ok((text, digest))
}

fn local(parent: &str, reference: &str, uri: bool) -> Result<String, String> {
    let decoded = if uri {
        let raw = reference.split(['?', '#']).next().unwrap_or_default();
        percent_encoding::percent_decode_str(raw)
            .decode_utf8()
            .map_err(err)?
            .into_owned()
    } else {
        reference.to_string()
    };
    let path = decoded.replace('\\', "/");
    if path.starts_with('/') || path.contains([':', '\0']) || path.is_empty() || path.ends_with('/') {
        return Err(format!("Not a local relative reference: {reference}"));
    }
    let mut parts: Vec<_> = parent.split('/').collect();
    parts.pop();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts
                    .pop()
                    .ok_or_else(|| format!("Outside the library root: {reference}"))?;
            }
            name => parts.push(name),
        }
    }
    if parts.is_empty() {
        return Err(format!("Invalid file reference: {reference}"));
    }
    Ok(parts.join("/"))
}

fn gltf(text: &str) -> Result<Vec<String>, String> {
    let model: serde_json::Value = serde_json::from_str(text).map_err(err)?;
    let mut refs = vec![];
    for key in ["buffers", "images"] {
        if let Some(values) = model.get(key) {
            for item in values.as_array().ok_or_else(|| format!("Invalid glTF {key}"))? {
                if let Some(value) = item.get("uri") {
                    let uri = value.as_str().ok_or("Invalid glTF URI")?;
                    if !uri.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("data:")) {
                        refs.push(uri.to_owned());
                    }
                }
            }
        }
    }
    Ok(refs)
}

fn argument(text: &str) -> (&str, &str) {
    let text = text.trim_start();
    text.split_once(char::is_whitespace).unwrap_or((text, ""))
}

fn texture(mut text: &str) -> Result<String, String> {
    // -o, -s and -t take one to three numbers. Do not split a filename on spaces.
    while text.trim_start().starts_with('-') {
        let (flag, rest) = argument(text);
        text = rest;
        let count = match flag {
            "-o" | "-s" | "-t" => {
                for _ in 0..3 {
                    let (n, rest) = argument(text);
                    if n.parse::<f64>().is_err() {
                        break;
                    }
                    text = rest;
                }
                continue;
            }
            "-mm" => 2,
            "-blendu" | "-blendv" | "-boost" | "-bm" | "-cc" | "-clamp" | "-imfchan" | "-texres" | "-type"
            | "-colorspace" => 1,
            _ => return Err(format!("Unknown material option {flag}")),
        };
        for _ in 0..count {
            text = argument(text).1;
        }
    }
    Ok(text.trim().trim_matches('"').to_string())
}

fn wavefront(text: &str, material: bool) -> Result<Vec<String>, String> {
    let mut refs = Vec::new();
    for line in text.lines() {
        let (key, value) = argument(line.split('#').next().unwrap_or(""));
        let key = key.to_ascii_lowercase();
        if !material && key == "mtllib" {
            refs.push(value.trim().trim_matches('"').to_string());
        } else if material
            && (key.starts_with("map_") || matches!(key.as_str(), "bump" | "disp" | "decal" | "refl" | "norm"))
        {
            refs.push(texture(value)?);
        }
    }
    Ok(refs)
}

#[derive(Default)]
pub(super) struct Resolved {
    pub files: Vec<Asset>,
    pub digests: HashMap<i64, String>,
    pub problems: Vec<String>,
    pub warnings: Vec<String>,
}

fn lookup(db: &Mutex<Connection>, root: i64, rel: &str) -> Result<Option<Asset>, String> {
    let conn = db.lock().unwrap();
    let id = conn
        .query_row(
            "SELECT id FROM available_assets WHERE root_id=?1 AND rel_path=?2",
            params![root, rel],
            |r| r.get::<_, i64>(0),
        )
        .optional()
        .map_err(err)?;
    id.map(|id| db::asset(&conn, id)).transpose()
}

// Refuse links even if a path was indexed before a directory was swapped.
fn checked_source(root: &Path, asset: &Asset) -> Result<PathBuf, String> {
    let mut path = root.to_path_buf();
    for part in asset.rel_path.split('/') {
        if matches!(part, "" | "." | "..") || part.contains(['\\', ':']) {
            return Err("Invalid library path".into());
        }
        path.push(part);
        let m = fs::symlink_metadata(&path).map_err(err)?;
        if m.is_symlink() {
            return Err("Linked source path".into());
        }
    }
    if path != Path::new(&asset.path)
        || !path.is_file()
        || !path
            .canonicalize()
            .map_err(err)?
            .starts_with(root.canonicalize().map_err(err)?)
    {
        return Err("Source outside library root or missing".into());
    }
    Ok(path)
}

pub(super) fn resolve(db: &Mutex<Connection>, ids: &[i64]) -> Result<Resolved, String> {
    let (roots, selected) = {
        let c = db.lock().unwrap();
        (db::roots(&c).map_err(err)?, db::assets(&c, Some(ids)).map_err(err)?)
    };
    let roots: HashMap<_, _> = roots.into_iter().map(|r| (r.id, PathBuf::from(r.path))).collect();
    let mut selected: HashMap<_, _> = selected.into_iter().map(|a| (a.id, a)).collect();
    let mut result = Resolved::default();
    let mut seen = HashSet::new();
    for &id in ids {
        if !seen.insert(id) {
            continue;
        }
        match selected.remove(&id) {
            Some(a) => result.files.push(a),
            None => result.problems.push(format!("#{id}: no longer indexed")),
        }
    }
    let mut i = 0;
    while i < result.files.len() {
        let a = &result.files[i];
        i += 1;
        let root = a.root_id;
        let rel = a.rel_path.clone();
        let path = match checked_source(roots.get(&root).ok_or("Library root changed")?, a) {
            Ok(path) => path,
            Err(e) => return Err(format!("{rel}: {e}")),
        };
        if !matches!(a.ext.as_str(), "gltf" | "obj" | "mtl") {
            continue;
        }
        let (text, hash) = read_text(&path).map_err(|e| format!("{rel}: {e}"))?;
        result.digests.insert(a.id, hash);
        let text = text.trim_start_matches('\u{feff}');
        let uri = a.ext == "gltf";
        let refs = if uri {
            gltf(text)
        } else {
            wavefront(text, a.ext == "mtl")
        }
        .map_err(|e| format!("{rel}: {e}"))?;
        if a.ext == "obj"
            && refs.is_empty()
            && let Some((stem, _)) = rel.rsplit_once('.')
            && let Some(m) = lookup(db, root, &format!("{stem}.mtl"))?
            && seen.insert(m.id)
        {
            result.files.push(m);
        }
        for reference in refs {
            if reference.contains("://") || reference.starts_with("//") {
                result
                    .warnings
                    .push(format!("{rel}: skipped external reference {reference}"));
                continue;
            }
            let target = match local(&rel, &reference, uri) {
                Ok(rel) => rel,
                Err(e) => {
                    result.problems.push(format!("{rel}: {e}"));
                    continue;
                }
            };
            match lookup(db, root, &target)? {
                Some(file) if seen.insert(file.id) => result.files.push(file),
                Some(_) => {}
                None => result.problems.push(format!("{rel}: missing or unindexed {target}")),
            }
        }
    }
    Ok(result)
}
