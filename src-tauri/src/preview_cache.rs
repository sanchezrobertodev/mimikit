//! One catalog read for visible cards. Only misses enter the decoder queues.
use crate::{AppState, Asset, analysis, asset, db, err, kind, thumbs, with_db};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::atomic::Ordering,
};
use tauri::{AppHandle, Manager, State};

#[derive(Deserialize)]
pub struct Source {
    id: i64,
    path: String,
    size: i64,
    stamp: i64,
}

impl Source {
    fn matches(&self, a: &Asset) -> bool {
        self.id == a.id && self.path == a.path && self.size == a.size && self.stamp == a.cache_stamp
    }

    pub(crate) fn current(&self, state: &AppState) -> Result<Asset, String> {
        let a = asset(state, self.id)?;
        self.matches(&a)
            .then_some(a)
            .ok_or_else(|| "Preview source changed".into())
    }
}

#[derive(Serialize)]
pub struct Lookup {
    path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    card: Option<String>,
    #[serde(rename = "relPath", skip_serializing_if = "Option::is_none")]
    rel_path: Option<String>,
    generation: u64,
    seq: u64,
}

fn output(dir: &Path, a: &Asset) -> PathBuf {
    if is_html(a) {
        return dir
            .join("html")
            .join(thumbs::cache_name(&a.path, a.size, a.cache_stamp));
    }
    dir.join(if a.kind == "font" {
        thumbs::sample_name(&a.path, a.size, a.cache_stamp)
    } else {
        thumbs::cache_name(&a.path, a.size, a.cache_stamp)
    })
}

fn is_html(a: &Asset) -> bool {
    matches!(a.ext.as_str(), "htm" | "html")
}

// Consult only indexed rows inside the asset's root. Never open paths supplied by a model or cached PNG.
// Missing dependencies are significant too, e.g. adding a previously missing material.
#[derive(Serialize, Deserialize, PartialEq, Debug)]
struct Dependency {
    path: String,
    version: Option<(i64, i64, i64)>,
}

fn dependencies(db: &Connection, root: i64, paths: Vec<String>) -> Result<Vec<Dependency>, String> {
    if paths.len() > 512 {
        return Err("Too many thumbnail dependencies".into());
    }
    let mut stmt = db
        .prepare_cached("SELECT id, size, cache_stamp FROM available_assets WHERE root_id=?1 AND rel_path=?2")
        .map_err(err)?;
    paths
        .into_iter()
        .map(|path| {
            let version = stmt
                .query_row((root, &path), |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()
                .map_err(err)?;
            Ok(Dependency { path, version })
        })
        .collect()
}

pub(crate) fn cached(state: &AppState, a: &Asset, out: &Path) -> bool {
    let Ok(manifest) = thumbs::inspect_png(out) else {
        return false;
    };
    if a.kind != "model" || a.ext == "blend" {
        return true;
    }
    matches_inputs(&state.db, a, manifest)
}

fn matches_inputs(db: &std::sync::Mutex<Connection>, a: &Asset, manifest: Option<Vec<u8>>) -> bool {
    let Some(saved) = manifest.and_then(|data| serde_json::from_slice::<Vec<Dependency>>(&data).ok()) else {
        return false;
    };
    if saved.is_empty() {
        return true;
    }
    let paths = saved.iter().map(|d| d.path.clone()).collect();
    dependencies(&db.lock().unwrap(), a.root_id, paths).is_ok_and(|now| now == saved)
}

fn cached_card(state: &AppState, a: &Asset, out: &Path) -> Option<String> {
    let png = state.storage.read_card(out)?;
    let manifest = thumbs::inspect_reader(png.as_slice()).ok()?;
    if !matches_inputs(&state.db, a, manifest) {
        return None;
    }
    Some(format!("data:image/png;base64,{}", STANDARD.encode(png)))
}

#[tauri::command]
pub async fn thumbnail_lookup(app: AppHandle, sources: Vec<Source>) -> Result<Vec<Option<Lookup>>, String> {
    if sources.len() > 64 {
        return Err("Preview batch too large".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let guard = state.preview_generation.read().unwrap();
        let generation = *guard;
        let ids = sources.iter().map(|s| s.id).collect::<Vec<_>>();
        let seq = state.seq.load(Ordering::SeqCst);
        let rows = with_db(&state, |db| db::assets(db, Some(&ids)))?;
        let by_id: HashMap<_, _> = rows.iter().map(|a| (a.id, a)).collect();
        Ok(sources
            .iter()
            .map(|source| {
                let a = by_id.get(&source.id).filter(|a| source.matches(a))?;
                let out = output(&state.thumbs_dir, a);
                if is_html(a) {
                    return Some(Lookup {
                        path: None,
                        rel_path: None,
                        card: cached_card(&state, a, &out),
                        generation,
                        seq,
                    });
                }
                let path = cached(&state, a, &out).then(|| {
                    state.storage.protect(&out);
                    analysis::viewed(&app, a);
                    out.display().to_string()
                });
                // An early request from the meaning index may predate the UI catalog.
                let rel_path = (path.is_none() && a.kind == "model").then(|| a.rel_path.clone());
                Some(Lookup {
                    path,
                    card: None,
                    rel_path,
                    generation,
                    seq,
                })
            })
            .collect())
    })
    .await
    .map_err(err)?
}

pub(crate) fn check_generation(
    state: &AppState,
    generation: u64,
) -> Result<std::sync::RwLockReadGuard<'_, u64>, String> {
    let guard = state.preview_generation.read().unwrap();
    if *guard != generation {
        return Err("Preview cache was cleared".into());
    }
    Ok(guard)
}

#[tauri::command]
pub async fn thumbnail(
    app: AppHandle,
    state: State<'_, AppState>,
    source: Source,
    generation: u64,
) -> Result<String, String> {
    let _permit = state.thumb_permits.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _guard = check_generation(&state, generation)?;
        let a = source.current(&state)?;
        if !kind::drawable(&a.ext) {
            return Err("No thumbnail".into());
        }
        let out = output(&state.thumbs_dir, &a);
        thumbs::thumbnail(Path::new(&a.path), &a.ext, &out)?;
        state.storage.protect(&out);
        source.current(&state)?;
        analysis::viewed(&app, &a);
        Ok(out.display().to_string())
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub async fn save_thumbnail(
    app: AppHandle,
    source: Source,
    generation: u64,
    seq: u64,
    paths: Vec<String>,
    png: Vec<u8>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let _guard = check_generation(&state, generation)?;
        let a = source.current(&state)?;
        let out = output(&state.thumbs_dir, &a);
        let html = is_html(&a);
        if html && (paths.len() > 6 || !(1..=crate::TEXT_LIMIT as i64).contains(&a.size)) {
            return Err("Invalid HTML thumbnail inputs".into());
        }
        let bytes = match a.kind.as_str() {
            _ if html || (a.kind == "model" && a.ext != "blend") => {
                let deps = dependencies(&state.db.lock().unwrap(), a.root_id, paths)?;
                if !deps.is_empty() && seq != state.seq.load(Ordering::SeqCst) {
                    return Err("Thumbnail inputs changed during rendering".into());
                }
                thumbs::with_manifest(png, &serde_json::to_vec(&deps).map_err(err)?)?
            }
            "video" | "font" => png,
            _ => return Err("Unexpected preview kind".into()),
        };
        if html {
            state.storage.save_card(&out, &bytes)?;
        } else {
            thumbs::save_png(&bytes, &out)?;
            state.storage.protect(&out);
        }
        Ok(out.display().to_string())
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn html_card_checks_linked_revisions_even_when_the_page_is_unchanged() {
        let db = db::open_memory();
        db.execute_batch(
            "INSERT INTO roots(path) VALUES('/board');
            INSERT INTO assets(root_id, rel_path, name, ext, kind, size, mtime, seen)
            VALUES(1, 'map.htm','map.htm','htm','other',23,5,1),
                  (1, 'land.png','land.png','png','image',123,5,1)",
        )
        .unwrap();
        let doc = db::asset(&db, 1).unwrap();
        let deps = dependencies(&db, doc.root_id, vec!["land.png".into()]).unwrap();
        let db = std::sync::Mutex::new(db);
        let valid = || matches_inputs(&db, &doc, Some(serde_json::to_vec(&deps).unwrap()));
        assert!(valid());
        assert!(!matches_inputs(&db, &doc, None));
        db.lock()
            .unwrap()
            .execute("UPDATE assets SET replacement=999 WHERE id=2", [])
            .unwrap();
        assert!(!valid());
        db.lock()
            .unwrap()
            .execute(
                "UPDATE assets SET replacement=NULL, rel_path='moved.png' WHERE id=2",
                [],
            )
            .unwrap();
        assert!(!valid());
    }

    #[test]
    fn replacement_texture_and_relinked_sources_invalidate_previews() {
        let db = db::open_memory();
        db.execute_batch(
            "INSERT INTO roots(path) VALUES('/game');
            INSERT INTO assets(root_id, rel_path, name, ext, kind, size, mtime, seen)
            VALUES(1, 'red.png','red.png','png','image',123,5,1)",
        )
        .unwrap();
        let a = db::asset(&db, 1).unwrap();
        let source = Source {
            id: 1,
            path: a.path.clone(),
            size: 123,
            stamp: 5,
        };
        let inputs = || dependencies(&db, 1, vec!["red.png".into(), "mat.mtl".into()]).unwrap();
        let first = inputs();
        assert!(source.matches(&a));
        assert_eq!(first, inputs());
        db.execute("UPDATE assets SET replacement=999 WHERE id=1", []).unwrap();
        assert_ne!(first, inputs());
        assert!(!source.matches(&db::asset(&db, 1).unwrap()));
        db.execute_batch("UPDATE assets SET replacement=NULL; UPDATE roots SET path='/moved'")
            .unwrap();
        assert!(!source.matches(&db::asset(&db, 1).unwrap()));
        db.execute("UPDATE assets SET missing_path=rel_path WHERE id=1", [])
            .unwrap();
        assert_ne!(first, inputs());
    }
}
