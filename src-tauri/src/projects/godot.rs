//! Direct, path-based evidence only. Run on demand, outside the DB lock.
//! A missing match says nothing about scripts, UID-only links or binary scenes.
use rusqlite::Connection;
use serde::Serialize;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::Path,
    sync::Mutex,
};
use walkdir::WalkDir;

#[derive(Default, Serialize)]
pub struct Evidence {
    godot: bool,
    checked: usize,
    partial: bool,
    references: BTreeMap<String, BTreeSet<String>>,
}

fn external(line: &str) -> Option<&str> {
    let mut fields = line.trim().strip_prefix("[ext_resource ")?.strip_suffix(']')?.trim();
    while !fields.is_empty() {
        let (key, rest) = fields.split_once('=')?;
        let quoted = rest.trim_start().strip_prefix('"')?;
        let (value, next) = quoted.split_once('"')?;
        if value.contains('\\') {
            return None;
        }
        if key.trim() == "path" {
            let path = value.strip_prefix("res://")?;
            return (!path.split('/').any(|part| matches!(part, "" | "." | ".."))).then_some(path);
        }
        fields = next.trim_start();
    }
    None
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

fn inspect(root: &Path, wanted: &BTreeSet<String>) -> Evidence {
    let mut result = Evidence::default();
    if !regular(&root.join("project.godot")) {
        return result;
    }
    result.godot = true;
    if wanted.is_empty() {
        return result;
    }
    const FILE_LIMIT: u64 = 8 * 1024 * 1024;
    let mut budget = 128 * 1024 * 1024u64;
    let mut matches = 0;
    let entries = WalkDir::new(root).follow_links(false).into_iter().filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        if !e.file_type().is_dir() {
            return !e.path_is_symlink();
        }
        let name = e.file_name().to_string_lossy().to_ascii_lowercase();
        !name.starts_with('.')
            && !matches!(
                name.as_str(),
                "build"
                    | "builds"
                    | "dist"
                    | "target"
                    | "bin"
                    | "obj"
                    | "cache"
                    | "temp"
                    | "library"
                    | "node_modules"
                    | "export"
                    | "exports"
            )
            && !e.path_is_symlink()
            && !e.path().join(".gdignore").exists()
            && !e.path().join("project.godot").exists()
            && e.path().canonicalize().is_ok_and(|p| p.starts_with(root))
    });
    for (n, item) in entries.enumerate() {
        if n >= 100_000 || budget == 0 || matches >= 10_000 {
            result.partial = true;
            break;
        }
        let Ok(entry) = item else {
            result.partial = true;
            continue;
        };
        let path = entry.path();
        if !entry.file_type().is_file() || !matches!(path.extension().and_then(|s| s.to_str()), Some("tscn" | "tres")) {
            continue;
        }
        let mut data = Vec::new();
        let limit = budget.min(FILE_LIMIT);
        let read = fs::File::open(path).and_then(|f| f.take(limit + 1).read_to_end(&mut data));
        let Ok(bytes) = read else {
            result.partial = true;
            continue;
        };
        budget = budget.saturating_sub(bytes as u64);
        if bytes as u64 > limit {
            result.partial = true;
            continue;
        }
        let Ok(text) = std::str::from_utf8(&data) else {
            result.partial = true;
            continue;
        };
        let mut lines = text
            .trim_start_matches('\u{feff}')
            .lines()
            .map(str::trim)
            .filter(|l| !l.is_empty() && !l.starts_with(';'));
        if !lines
            .next()
            .is_some_and(|l| l.starts_with("[gd_scene ") || l.starts_with("[gd_resource "))
        {
            result.partial = true;
            continue;
        }
        result.checked += 1;
        let descriptor = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        for line in lines {
            // Resource declarations precede subresources, nodes and scripts.
            if !line.starts_with("[ext_resource ") {
                break;
            }
            if let Some(target) = external(line)
                && wanted.contains(target)
            {
                result
                    .references
                    .entry(target.to_string())
                    .or_default()
                    .insert(descriptor.clone());
                matches += 1;
                if matches >= 10_000 {
                    result.partial = true;
                    break;
                }
            }
        }
    }
    result
}

pub fn check(db: &Mutex<Connection>, project: i64) -> Result<Evidence, String> {
    let (folder, wanted) = {
        let conn = db.lock().unwrap();
        let path = conn
            .query_row("SELECT path FROM projects WHERE id=?1 AND active=1", [project], |r| {
                r.get::<_, String>(0)
            })
            .map_err(crate::err)?;
        let wanted = super::workspace::items(&conn, project, true)
            .map_err(crate::err)?
            .into_iter()
            .map(|i| i.path.replace('\\', "/"))
            .collect();
        (path, wanted)
    };
    let root = Path::new(&folder).canonicalize().map_err(crate::err)?;
    Ok(inspect(&root, &wanted))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_report_exported_paths_declared_in_project_resources() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let wanted = BTreeSet::from(["Art/My icon.png".into(), "icon.png".into()]);
        let text = r#"[gd_scene format=3]

[ext_resource type="Texture2D" uid="uid://short" path="res://Art/My icon.png" id="1"]
[ext_resource type="Texture2D" path="res://Else/icon.png" id="2"]
[ext_resource type="Texture2D" path="res://../icon.png" id="3"]

[node name="Root" type="Sprite2D"]
[ext_resource path="res://icon.png" id="4"]
"#;
        fs::write(root.join("Level.tscn"), text).unwrap();
        assert!(!inspect(&root, &wanted).godot);
        fs::write(root.join("project.godot"), "config_version=5").unwrap();
        for dir in [".godot", "build", "ignored", "other"] {
            fs::create_dir(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("Ghost.tscn"), text).unwrap();
        }
        fs::write(root.join("ignored/.gdignore"), "").unwrap();
        fs::write(root.join("other/project.godot"), "").unwrap();
        fs::write(root.join("Tile.tres"), text.replace("gd_scene", "gd_resource")).unwrap();
        let found = inspect(&root, &wanted);
        assert_eq!(found.checked, 2);
        assert_eq!(found.references.len(), 1);
        assert_eq!(
            found.references["Art/My icon.png"],
            BTreeSet::from(["Level.tscn".into(), "Tile.tres".into()])
        );
        assert!(!found.partial);
    }
}
