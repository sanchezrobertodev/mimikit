//! On-demand, read-only comparison. Paths and hashes never come from the renderer.
use super::*;
use crate::{AppState, err, storage};
use notify_debouncer_full::file_id::{FileId, get_file_id};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::time::SystemTime;
use tauri::{AppHandle, Manager};

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Input {
    Pack { id: i64 },
    Folder { root: i64, path: String },
    Zip { id: i64 },
}

#[derive(PartialEq)]
struct Row {
    file: PathBuf,
    name: String,
    missing: bool,
}

// Re-read this manifest after the comparison to catch edits to memberships,
// moves and root relinks. No disk access to assets under the catalog lock.
fn catalog(db: &Connection, input: &Input, stop: &AtomicBool) -> Result<Vec<Row>, String> {
    let (id, prefix, query) = match input {
        Input::Pack { id } => (
            *id,
            "",
            "SELECT r.path,coalesce(a.missing_path,a.rel_path),a.missing_path,p.folder
          FROM pack_assets m JOIN packs p ON p.id=m.pack_id JOIN assets a ON a.id=m.asset_id
          JOIN roots r ON r.id=a.root_id WHERE p.id=?1 ORDER BY a.id LIMIT 100001",
        ),
        Input::Folder { root, path } => (
            *root,
            path.as_str(),
            "SELECT r.path,a.rel_path,NULL,?2
          FROM available_assets a JOIN roots r ON r.id=a.root_id WHERE a.root_id=?1 AND
          (?2='' OR substr(a.rel_path,1,length(?2)+1)=?2||'/') ORDER BY a.id LIMIT 100001",
        ),
        Input::Zip { id } => (
            *id,
            "",
            "SELECT r.path,a.rel_path,NULL,''
          FROM available_assets a JOIN roots r ON r.id=a.root_id WHERE a.id=?1",
        ),
    };
    let mut stmt = db.prepare(query).map_err(err)?;
    let mut rows = if stmt.parameter_count() == 2 {
        stmt.query(rusqlite::params![id, prefix])
    } else {
        stmt.query([id])
    }
    .map_err(err)?;
    let mut result = Vec::new();
    let mut budget = MAX_DIRECTORY as usize;
    while let Some(r) = rows.next().map_err(err)? {
        active(stop)?;
        let root: String = r.get(0).map_err(err)?;
        let rel: String = r.get(1).map_err(err)?;
        let folder: String = r.get(3).map_err(err)?;
        let missing = r.get::<_, Option<String>>(2).map_err(err)?.is_some();
        if result.len() >= MAX_ENTRIES || root.len() + rel.len() > budget {
            return Err("limit".into());
        }
        budget -= root.len() + rel.len();
        let name = rel.strip_prefix(&format!("{folder}/")).unwrap_or(&rel).to_owned();
        let safe = rel
            .split('/')
            .all(|s| !matches!(s, "" | "." | "..") && !s.contains(['\\', ':']));
        result.push(Row {
            file: Path::new(&root).join(&rel),
            name,
            missing: missing || !safe,
        });
    }
    if result.is_empty() {
        return Err("empty".into());
    }
    Ok(result)
}

#[derive(PartialEq)]
struct Stamp(FileId, u64, SystemTime);

fn stamp(file: &Path) -> Option<Stamp> {
    let m = file.symlink_metadata().ok()?;
    if !m.is_file() || storage::linked(&m) {
        return None;
    }
    storage::directory(file.parent()?).ok()?;
    Some(Stamp(get_file_id(file).ok()?, m.len(), m.modified().ok()?))
}

fn active(stop: &AtomicBool) -> Result<(), String> {
    if stop.load(Ordering::Acquire) {
        Err("cancelled".into())
    } else {
        Ok(())
    }
}

struct Item {
    name: String,
    index: usize,
    size: u64,
    readable: bool,
    digest: Option<blake3::Hash>,
}

struct Side {
    rows: Vec<Row>,
    stamps: Vec<Option<Stamp>>,
    archive: Option<Archive>,
    items: Vec<Item>,
}

impl Side {
    fn load(db: &Mutex<Connection>, input: &Input, stop: &AtomicBool) -> Result<Self, String> {
        let rows = catalog(&db.lock().unwrap(), input, stop)?;
        let mut stamps = Vec::with_capacity(rows.len());
        for row in &rows {
            active(stop)?;
            stamps.push(if row.missing { None } else { stamp(&row.file) });
        }
        let mut archive = None;
        let mut items = Vec::new();
        if matches!(input, Input::Zip { .. }) {
            if stamps[0].is_none() || !rows[0].file.extension().is_some_and(|e| e.eq_ignore_ascii_case("zip")) {
                return Err("unavailable".into());
            }
            let zip = Archive::list(File::open(&rows[0].file).map_err(err)?, stop).map_err(err)?;
            for (index, m) in zip.members().iter().enumerate() {
                if m.kind != Kind::Directory {
                    items.push(Item {
                        name: m.name.to_string(),
                        index,
                        size: m.size,
                        readable: m.kind == Kind::File,
                        digest: None,
                    });
                }
            }
            archive = Some(zip);
        } else {
            for (index, row) in rows.iter().enumerate() {
                items.push(Item {
                    name: row.name.clone(),
                    index,
                    size: stamps[index].as_ref().map_or(0, |s| s.1),
                    readable: stamps[index].is_some(),
                    digest: None,
                });
            }
        }
        if items.is_empty() {
            return Err("empty".into());
        }
        Ok(Self {
            rows,
            stamps,
            archive,
            items,
        })
    }

    fn hash(&mut self, peer: &Self, stop: &AtomicBool) -> Result<(), String> {
        let sizes: HashSet<_> = peer.items.iter().map(|i| i.size).collect();
        let mut limit = if self.archive.is_some() {
            MAX_TOTAL
        } else {
            32 * 1024 * MIB
        };
        let mut buffer = vec![0u8; 128 * 1024];
        for item in &mut self.items {
            active(stop)?;
            if !item.readable || !sizes.contains(&item.size) {
                continue;
            }
            if item.size > limit {
                item.readable = false;
                continue;
            }
            limit -= item.size;
            let mut h = blake3::Hasher::new();
            let result = if let Some(zip) = &self.archive {
                zip.read_members(&[item.index], stop, |_, chunk| {
                    h.update(chunk);
                    Ok(())
                })
            } else {
                let row = &self.rows[item.index];
                (|| -> io::Result<()> {
                    if stamp(&row.file) != self.stamps[item.index] {
                        return Err(invalid("Changed file"));
                    }
                    let mut file = File::open(&row.file)?.take(item.size + 1);
                    let mut total = 0;
                    loop {
                        if stop.load(Ordering::Acquire) {
                            return Err(invalid("Cancelled"));
                        }
                        let n = file.read(&mut buffer)?;
                        if n == 0 {
                            break;
                        }
                        total += n as u64;
                        h.update(&buffer[..n]);
                    }
                    if total != item.size {
                        return Err(invalid("Changed length"));
                    }
                    Ok(())
                })()
            };
            if result.is_ok() {
                item.digest = Some(h.finalize())
            } else {
                item.readable = false
            }
        }
        active(stop)
    }

    fn verify(&self, db: &Mutex<Connection>, input: &Input, stop: &AtomicBool) -> Result<(), String> {
        for (row, old) in self.rows.iter().zip(&self.stamps) {
            active(stop)?;
            if !row.missing && stamp(&row.file) != *old {
                return Err("changed".into());
            }
        }
        if self.rows != catalog(&db.lock().unwrap(), input, stop)? {
            return Err("changed".into());
        }
        Ok(())
    }
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Difference {
    kind: &'static str,
    left: Option<String>,
    right: Option<String>,
}

fn pair<K: std::hash::Hash + Eq>(
    left: &mut [Option<Item>],
    right: &mut [Option<Item>],
    key: impl Fn(&Item) -> Option<K>,
    kind: &'static str,
    report: &mut Vec<Difference>,
) {
    let mut matches = HashMap::<K, Vec<usize>>::new();
    for (index, entry) in right.iter().enumerate().rev() {
        if let Some(k) = entry.as_ref().and_then(&key) {
            matches.entry(k).or_default().push(index);
        }
    }
    for entry in left {
        if let Some(index) = entry.as_ref().and_then(&key).and_then(|k| matches.get_mut(&k)?.pop()) {
            let a = entry.take().unwrap();
            let b = right[index].take().unwrap();
            report.push(Difference {
                kind: if a.readable && b.readable { kind } else { "unknown" },
                left: Some(a.name),
                right: Some(b.name),
            });
        }
    }
}

fn report(a: Vec<Item>, b: Vec<Item>) -> Vec<Difference> {
    let unknown_a = a.iter().any(|item| !item.readable);
    let unknown_b = b.iter().any(|item| !item.readable);
    let mut left: Vec<_> = a.into_iter().map(Some).collect();
    let mut right: Vec<_> = b.into_iter().map(Some).collect();
    let mut result = Vec::new();
    // One-to-one matching keeps duplicates distinct. A path alone never proves equality.
    pair(
        &mut left,
        &mut right,
        |i| Some((i.name.clone(), i.digest?)),
        "equal",
        &mut result,
    );
    pair(&mut left, &mut right, |i| i.digest, "renamed", &mut result);
    pair(&mut left, &mut right, |i| Some(i.name.clone()), "changed", &mut result);
    for i in left.into_iter().flatten() {
        result.push(Difference {
            kind: if i.readable && !unknown_b { "left" } else { "unknown" },
            left: Some(i.name),
            right: None,
        });
    }
    for i in right.into_iter().flatten() {
        result.push(Difference {
            kind: if i.readable && !unknown_a { "right" } else { "unknown" },
            left: None,
            right: Some(i.name),
        });
    }
    result
}

#[tauri::command]
pub async fn compare_packs(
    app: AppHandle,
    left: Input,
    right: Input,
    token: String,
) -> Result<Vec<Difference>, String> {
    let job = app.state::<AppState>().copies.start(Some(&token))?;
    static WORK: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
    let _permit = WORK.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut a = Side::load(&state.db, &left, &job.cancel)?;
        let mut b = Side::load(&state.db, &right, &job.cancel)?;
        a.hash(&b, &job.cancel)?;
        b.hash(&a, &job.cancel)?;
        a.verify(&state.db, &left, &job.cancel)?;
        b.verify(&state.db, &right, &job.cancel)?;
        let result = report(a.items, b.items);
        active(&job.cancel)?;
        Ok(result)
    })
    .await
    .map_err(err)?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::tests::fixture;
    use std::fs;

    #[test]
    fn compare_folder_and_zip_preserves_duplicates_and_rejects_changes() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir(root.join("old")).unwrap();
        let zip = fixture(&[
            ("one", b"1", CompressionMethod::STORE),
            ("one", b"1", CompressionMethod::DEFLATE),
            ("new", b"2", CompressionMethod::STORE),
            ("same", b"b", CompressionMethod::STORE),
            ("only", b"ccc", CompressionMethod::STORE),
        ]);
        fs::write(root.join("next.zip"), &zip).unwrap();
        fs::write(root.join("old/one"), b"1").unwrap();
        fs::write(root.join("old/before"), b"2").unwrap();
        fs::write(root.join("old/same"), b"a").unwrap();
        let conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.to_str().unwrap()])
            .unwrap();
        for name in ["next.zip", "old/one", "old/before", "old/same"] {
            conn.execute(
                "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime) VALUES(1,?1,?1,'','other',0,0)",
                [name],
            )
            .unwrap();
        }
        let changes = conn.total_changes();
        let db = Mutex::new(conn);
        let source = Input::Folder {
            root: 1,
            path: "old".into(),
        };
        let other = Input::Zip { id: 1 };
        let stop = AtomicBool::new(false);
        let mut a = Side::load(&db, &source, &stop).unwrap();
        let mut b = Side::load(&db, &other, &stop).unwrap();
        a.hash(&b, &stop).unwrap();
        b.hash(&a, &stop).unwrap();
        a.verify(&db, &source, &stop).unwrap();
        b.verify(&db, &other, &stop).unwrap();
        assert_eq!(fs::read(root.join("next.zip")).unwrap(), zip);
        assert_eq!(db.lock().unwrap().total_changes(), changes);
        stop.store(true, Ordering::Release);
        assert_eq!(b.hash(&a, &stop), Err("cancelled".into()));
        stop.store(false, Ordering::Release);
        fs::write(root.join("old/one"), b"changed").unwrap();
        assert_eq!(a.verify(&db, &source, &stop), Err("changed".into()));
        let result = report(a.items, b.items);
        assert_eq!(
            result.iter().map(|d| d.kind).collect::<Vec<_>>(),
            ["equal", "renamed", "changed", "right", "right"]
        );
    }

    #[test]
    fn missing_pack_rows_keep_the_original_display_name_without_reading_a_replacement() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        fs::create_dir(root.join("Art")).unwrap();
        fs::write(root.join("Art/tile.png"), b"replacement").unwrap();
        let conn = db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.to_str().unwrap()])
            .unwrap();
        conn.execute_batch(
            "INSERT INTO assets (root_id,rel_path,name,ext,kind,size,mtime,missing_path)
             VALUES (1,'/missing/1','tile.png','png','image',10,0,'Art/tile.png');
             INSERT INTO packs (title,creator,source_url,version,root_id,folder) VALUES ('Demo','','','',1,'Art');
             INSERT INTO pack_assets (pack_id,asset_id) VALUES (1,1);",
        )
        .unwrap();
        let side = Side::load(&Mutex::new(conn), &Input::Pack { id: 1 }, &AtomicBool::new(false)).unwrap();
        assert_eq!(side.items[0].name, "tile.png");
        assert!(!side.items[0].readable);
        assert!(side.stamps[0].is_none());
    }

    #[test]
    fn unsupported_members_cannot_establish_equality_or_uniqueness() {
        let make = |name: &str, readable| Item {
            name: name.into(),
            index: 0,
            size: 1,
            readable,
            digest: None,
        };
        let result = report(vec![make("a", false)], vec![make("a", true), make("b", true)]);
        assert!(result.iter().all(|d| d.kind == "unknown"));
    }
}
