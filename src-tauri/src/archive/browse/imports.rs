//! ZIP imports live in the backed-up catalog. The search index and the
//! original ZIP are optional once the files have been published.
use super::*;
use crate::{packs, scan, storage};
use rusqlite::{Connection, params};
use std::{fs::File, io::Read};

pub(crate) const SCHEMA: &str = "
CREATE TABLE archive_imports (
    batch TEXT PRIMARY KEY,
    source_id INTEGER REFERENCES assets(id) ON DELETE SET NULL,
    archive TEXT NOT NULL,
    revision TEXT NOT NULL,
    root_id INTEGER REFERENCES roots(id) ON DELETE SET NULL,
    folder TEXT NOT NULL,
    pack_id INTEGER UNIQUE REFERENCES packs(id) ON DELETE CASCADE,
    purchase TEXT NOT NULL DEFAULT ''
);
CREATE TABLE archive_members (
    batch TEXT NOT NULL REFERENCES archive_imports(batch) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    name TEXT NOT NULL,
    digest TEXT NOT NULL,
    asset_id INTEGER REFERENCES assets(id) ON DELETE SET NULL,
    PRIMARY KEY(batch,ordinal)
);
CREATE INDEX archive_source ON archive_imports(source_id);
CREATE INDEX archive_dest ON archive_imports(root_id);
CREATE INDEX archive_asset ON archive_members(asset_id);
";

const WAIT: &str = "waiting";
const STALE: &str = "changed";

/// Called only after no-replace publication. A cancelled transfer can be
/// reviewed after restart, without picking up siblings or skipped conflicts.
pub(super) fn record(
    db: &Mutex<Connection>,
    batch: &str,
    source: &Opened,
    root: &db::Root,
    dest: &Path,
    ordinal: usize,
    hash: blake3::Hash,
) -> Result<(), String> {
    let folder = if dest == Path::new(&root.path) {
        String::new()
    } else {
        scan::rel_of(Path::new(&root.path), dest).ok_or(STALE)?
    };
    let name = source.rel.rsplit('/').next().unwrap_or_default();
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction().map_err(err)?;
    tx.execute(
        "INSERT INTO archive_imports(batch,source_id,archive,revision,root_id,folder)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(batch) DO NOTHING",
        params![batch, source.id, name, source.revision, root.id, folder],
    )
    .map_err(err)?;
    tx.execute(
        "INSERT INTO archive_members(batch,ordinal,name,digest) VALUES(?1,?2,?3,?4)",
        params![
            batch,
            ordinal as i64,
            source.zip.members()[ordinal].name.as_ref(),
            hash.to_hex().as_str()
        ],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

#[derive(Serialize)]
pub(crate) struct Pending {
    batch: String,
    archive: String,
}

#[tauri::command(async)]
pub(crate) fn pending_imports(state: State<'_, AppState>) -> Result<Vec<Pending>, String> {
    let db = state.db.lock().unwrap();
    db.prepare("SELECT batch,archive FROM archive_imports WHERE pack_id IS NULL ORDER BY rowid DESC")
        .map_err(err)?
        .query_map([], |r| {
            Ok(Pending {
                batch: r.get(0)?,
                archive: r.get(1)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(err)
}

#[tauri::command]
pub(crate) fn dismiss_import(state: State<'_, AppState>, batch: String) -> Result<(), String> {
    let _permit = extract::WORKER.try_acquire().map_err(|_| WAIT)?;
    state
        .db
        .lock()
        .unwrap()
        .execute(
            "DELETE FROM archive_imports WHERE batch=?1 AND pack_id IS NULL",
            [batch],
        )
        .map_err(err)?;
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct Origin {
    archive: String,
    revision: String,
    purchase: String,
}

// Separate from list_packs so a private purchase reference is never serialized
// to the public pack, credits, agent context or export receipt.
#[tauri::command(async)]
pub(crate) fn pack_origin(state: State<'_, AppState>, id: i64) -> Result<Option<Origin>, String> {
    use rusqlite::OptionalExtension;
    state
        .db
        .lock()
        .unwrap()
        .query_row(
            "SELECT archive,revision,purchase FROM archive_imports WHERE pack_id=?1",
            [id],
            |r| {
                Ok(Origin {
                    archive: r.get(0)?,
                    revision: r.get(1)?,
                    purchase: r.get(2)?,
                })
            },
        )
        .optional()
        .map_err(err)
}

#[derive(Serialize, Debug, PartialEq)]
struct Item {
    ordinal: i64,
    name: String,
    id: Option<i64>,
    image: bool,
    #[serde(skip)]
    digest: String,
    #[serde(skip)]
    stamp: Option<i64>,
    #[serde(skip)]
    size: Option<i64>,
}

#[derive(Serialize, Debug, PartialEq)]
struct Import {
    archive: String,
    revision: String,
    folder: String,
    items: Vec<Item>,
    #[serde(skip)]
    source: Option<i64>,
    #[serde(skip)]
    root: i64,
    #[serde(skip)]
    base: String,
}

fn load(conn: &Connection, batch: &str) -> Result<Import, String> {
    let mut import = conn
        .query_row(
            "SELECT i.archive,i.revision,i.folder,i.source_id,i.root_id,r.path FROM archive_imports i
         JOIN roots r ON r.id=i.root_id WHERE i.batch=?1 AND i.pack_id IS NULL",
            [batch],
            |r| {
                Ok(Import {
                    archive: r.get(0)?,
                    revision: r.get(1)?,
                    folder: r.get(2)?,
                    source: r.get(3)?,
                    root: r.get(4)?,
                    base: r.get(5)?,
                    items: vec![],
                })
            },
        )
        .map_err(|_| STALE)?;
    let prefix = if import.folder.is_empty() {
        String::new()
    } else {
        format!("{}/", import.folder)
    };
    import.items = conn
        .prepare(
            "SELECT m.ordinal,m.name,m.digest,a.id,a.kind,a.cache_stamp,a.size
         FROM archive_members m LEFT JOIN available_assets a ON a.root_id=?2 AND a.rel_path=?3||m.name
         WHERE m.batch=?1 ORDER BY m.ordinal",
        )
        .map_err(err)?
        .query_map(params![batch, import.root, prefix], |r| {
            Ok(Item {
                ordinal: r.get(0)?,
                name: r.get(1)?,
                digest: r.get(2)?,
                id: r.get(3)?,
                image: r.get::<_, Option<String>>(4)?.as_deref() == Some("image"),
                stamp: r.get(5)?,
                size: r.get(6)?,
            })
        })
        .map_err(err)?
        .collect::<rusqlite::Result<_>>()
        .map_err(err)?;
    Ok(import)
}

#[derive(Serialize)]
struct Document {
    ordinal: usize,
    name: String,
    license: bool,
    text: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Review {
    #[serde(flatten)]
    import: Import,
    documents: Vec<Document>,
    incomplete: bool,
}

fn evidence(db: &Mutex<Connection>, import: &Import) -> Option<(Vec<Document>, bool)> {
    let (asset, root) = {
        let conn = db.lock().unwrap();
        let a = db::asset(&conn, import.source?).ok()?;
        let root = db::root(&conn, a.root_id).ok()?;
        (a, root)
    };
    let stop = AtomicBool::new(false);
    let source = Opened::load(asset.id, root.path.into(), asset.rel_path, &stop).ok()?;
    if source.revision != import.revision {
        return None;
    }
    let mut docs = Vec::new();
    let mut incomplete = false;
    for (ordinal, m) in source.zip.members().iter().enumerate() {
        if m.kind == Kind::Directory || kind::ignored_rel(&m.name, || false) {
            continue;
        }
        let name = m.name.rsplit('/').next()?.to_ascii_lowercase();
        let license = ["license", "licence", "copying"].iter().any(|s| name.starts_with(s));
        if !license && !name.starts_with("readme") && !name.starts_with("credits") {
            continue;
        }
        if docs.len() == 6 {
            incomplete = true;
            break;
        }
        let mut bytes = Vec::new();
        let text = if m.kind == Kind::File
            && m.size <= 65536
            && m.compressed <= 65536
            && source
                .zip
                .read_members(&[ordinal], &stop, |_, chunk| {
                    bytes.extend_from_slice(chunk);
                    Ok(())
                })
                .is_ok()
        {
            String::from_utf8(bytes).ok().filter(|s| !s.contains('\0')).map(|s| {
                if s.chars().count() > 4096 {
                    incomplete = true;
                }
                s.chars().take(4096).collect()
            })
        } else {
            None
        };
        incomplete |= text.is_none();
        docs.push(Document {
            ordinal,
            name: m.name.to_string(),
            license,
            text,
        });
    }
    source.verify(&stop).ok()?;
    Some((docs, incomplete))
}

#[tauri::command]
pub(crate) async fn review_import(app: AppHandle, batch: String) -> Result<Review, String> {
    let _permit = extract::WORKER.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let import = load(&state.db.lock().unwrap(), &batch)?;
        let (documents, incomplete) = evidence(&state.db, &import).unwrap_or((vec![], true));
        Ok(Review {
            import,
            documents,
            incomplete,
        })
    })
    .await
    .map_err(err)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Acceptance {
    details: packs::Details,
    purchase: String,
    license: String,
    attribution: String,
    document_id: Option<i64>,
    ids: Vec<i64>,
}

fn verify_files(import: &Import) -> Result<(), String> {
    let root = Path::new(&import.base);
    let dest = if import.folder.is_empty() {
        root.to_owned()
    } else {
        db::abs_path(&import.base, &import.folder)
    };
    let mut stamps = Vec::new();
    for item in &import.items {
        let size = item.size.ok_or(WAIT)?;
        let path = dest.join(&item.name);
        let parent = path.parent().ok_or(STALE)?;
        if !path.starts_with(root)
            || !path
                .symlink_metadata()
                .is_ok_and(|m| m.is_file() && !storage::linked(&m))
        {
            return Err(STALE.into());
        }
        storage::directory(parent).map_err(|_| STALE)?;
        let file = File::open(&path).map_err(|_| STALE)?;
        let stamp = identity(&file).ok_or(STALE)?;
        if file.metadata().map_err(|_| STALE)?.len() != size as u64 {
            return Err(STALE.into());
        }
        let mut h = blake3::Hasher::new();
        h.update_reader(file.take(size as u64 + 1)).map_err(|_| STALE)?;
        if h.finalize().to_hex().as_str() != item.digest {
            return Err(STALE.into());
        }
        stamps.push((path, stamp));
    }
    for (path, stamp) in stamps {
        if File::open(path).ok().and_then(|f| identity(&f)).as_ref() != Some(&stamp) {
            return Err(STALE.into());
        }
    }
    Ok(())
}

fn accept(db: &Mutex<Connection>, batch: &str, input: &Acceptance) -> Result<i64, String> {
    let import = load(&db.lock().unwrap(), batch)?;
    let ids: Vec<_> = import
        .items
        .iter()
        .map(|m| m.id.ok_or(WAIT))
        .collect::<Result<_, _>>()?;
    if ids.is_empty() || ids != input.ids || input.document_id.is_some_and(|id| !ids.contains(&id)) {
        return Err(STALE.into());
    }
    // Read the actual published bytes outside the catalog lock. A same-name
    // replacement, even one with a restored timestamp, must not inherit rights.
    verify_files(&import)?;
    let mut conn = db.lock().unwrap();
    let tx = conn.transaction().map_err(err)?;
    if load(&tx, batch)? != import {
        return Err(STALE.into());
    }
    tx.execute(
        "INSERT INTO packs(title,creator,source_url,version,root_id,folder) VALUES(?1,'','','',?2,?3)",
        params![input.details.title.trim(), import.root, import.folder],
    )
    .map_err(err)?;
    let id = tx.last_insert_rowid();
    for item in &import.items {
        tx.execute(
            "INSERT INTO pack_assets(pack_id,asset_id) VALUES(?1,?2)",
            params![id, item.id],
        )
        .map_err(err)?;
        tx.execute(
            "UPDATE archive_members SET asset_id=?1 WHERE batch=?2 AND ordinal=?3",
            params![item.id, batch, item.ordinal],
        )
        .map_err(err)?;
    }
    packs::update(&tx, id, &input.details)?;
    // Only the existing, explicit license review can mark a record reviewed.
    // Do not touch any per-asset overrides or other pack defaults.
    tx.execute(
        "INSERT INTO licenses(pack_id,license,attribution,reviewed,tags,document_id,document_stamp,document_size)
        SELECT ?1,?2,?3,0,'',a.id,a.cache_stamp,a.size FROM (SELECT 1) LEFT JOIN available_assets a ON a.id=?4",
        params![id, input.license.trim(), input.attribution.trim(), input.document_id],
    )
    .map_err(err)?;
    tx.execute(
        "UPDATE archive_imports SET pack_id=?1,purchase=?2 WHERE batch=?3",
        params![id, input.purchase.trim(), batch],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

#[tauri::command]
pub(crate) async fn accept_import(app: AppHandle, batch: String, input: Acceptance) -> Result<i64, String> {
    let _permit = extract::WORKER.acquire().await.map_err(err)?;
    tauri::async_runtime::spawn_blocking(move || accept(&app.state::<AppState>().db, &batch, &input))
        .await
        .map_err(err)?
}

#[cfg(test)]
mod tests;
