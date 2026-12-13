//! Library-only license records. A document that disappears must not silently
//! turn a reviewed record into a reviewed record without supporting evidence.
use crate::{db, err};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use std::{io::Write, path::Path};

pub const SCHEMA: &str = "
CREATE TABLE licenses (
    id INTEGER PRIMARY KEY,
    pack_id INTEGER UNIQUE REFERENCES packs(id) ON DELETE CASCADE,
    asset_id INTEGER UNIQUE REFERENCES assets(id) ON DELETE CASCADE,
    license TEXT NOT NULL,
    attribution TEXT NOT NULL,
    reviewed INTEGER NOT NULL,
    tags TEXT NOT NULL,
    document_id INTEGER REFERENCES assets(id) ON DELETE SET NULL,
    document_stamp INTEGER,
    document_size INTEGER,
    CHECK ((pack_id IS NULL) != (asset_id IS NULL))
);
CREATE INDEX license_documents ON licenses(document_id);
CREATE TRIGGER pack_credit_changed AFTER UPDATE OF creator,source_url,version ON packs
WHEN OLD.creator IS NOT NEW.creator OR OLD.source_url IS NOT NEW.source_url OR OLD.version IS NOT NEW.version
BEGIN
    UPDATE licenses SET reviewed=0 WHERE pack_id=NEW.id;
END;
";

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub pack_id: Option<i64>,
    pub asset_id: Option<i64>,
    license: String,
    attribution: String,
    reviewed: bool,
    tags: String,
    document_id: Option<i64>,
    document_stamp: Option<i64>,
    document_size: Option<i64>,
    #[serde(default)]
    stale: bool,
}

fn current(path: &Path, size: i64, mtime: i64) -> bool {
    path.metadata().is_ok_and(|m| {
        m.is_file()
            && m.len() as i64 == size
            && m.modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .is_some_and(|t| t.as_millis() as i64 == mtime)
    })
}

pub fn list(conn: &Connection) -> rusqlite::Result<Vec<Record>> {
    let mut stmt = conn.prepare(
        "SELECT l.pack_id,l.asset_id,l.license,l.attribution,l.reviewed,l.tags,l.document_id,
          l.document_stamp IS NOT NULL AND (a.cache_stamp IS NOT l.document_stamp OR a.size IS NOT l.document_size),
          r.path,a.rel_path,a.size,a.mtime,l.document_stamp,l.document_size
         FROM licenses l LEFT JOIN available_assets a ON a.id=l.document_id LEFT JOIN roots r ON r.id=a.root_id",
    )?;
    stmt.query_map([], |r| {
        let mut stale: bool = r.get(7)?;
        let document_id: Option<i64> = r.get(6)?;
        if document_id.is_some() && !stale {
            let path = db::abs_path(&r.get::<_, String>(8)?, &r.get::<_, String>(9)?);
            let size: i64 = r.get(10)?;
            let mtime: i64 = r.get(11)?;
            stale = !current(&path, size, mtime);
        }
        Ok(Record {
            pack_id: r.get(0)?,
            asset_id: r.get(1)?,
            license: r.get(2)?,
            attribution: r.get(3)?,
            reviewed: r.get::<_, bool>(4)? && !stale,
            tags: r.get(5)?,
            document_id,
            document_stamp: r.get(12)?,
            document_size: r.get(13)?,
            stale,
        })
    })?
    .collect()
}

pub fn save(conn: &mut Connection, record: &Record, clear: bool) -> Result<(), String> {
    let tx = conn.transaction().map_err(err)?;
    match (record.pack_id, record.asset_id) {
        (Some(id), None) => {
            tx.query_row("SELECT 1 FROM packs WHERE id=?1", [id], |_| Ok(()))
                .map_err(err)?;
        }
        (None, Some(id)) => {
            db::asset(&tx, id)?;
        }
        _ => return Err("Choose a pack or an asset.".into()),
    }
    tx.execute(
        "DELETE FROM licenses WHERE pack_id=?1 OR asset_id=?2",
        params![record.pack_id, record.asset_id],
    )
    .map_err(err)?;
    if !clear {
        if record.stale {
            return Err("Check the source document before saving.".into());
        }
        let doc = record.document_id.map(|id| db::asset(&tx, id)).transpose()?;
        if let Some(a) = &doc
            && (record.document_stamp != Some(a.cache_stamp)
                || record.document_size != Some(a.size)
                || !current(Path::new(&a.path), a.size, a.mtime))
        {
            return Err("The source document changed. Select it again and review the new version.".into());
        }
        let tags = if record.pack_id.is_some() {
            record.tags.trim()
        } else {
            ""
        };
        tx.execute("INSERT INTO licenses(pack_id,asset_id,license,attribution,reviewed,tags,document_id,document_stamp,document_size)
            VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![record.pack_id,record.asset_id,record.license.trim(),record.attribution.trim(),
                record.reviewed && !record.license.trim().is_empty(),tags,record.document_id,
                doc.as_ref().map(|a|a.cache_stamp),doc.as_ref().map(|a|a.size)]).map_err(err)?;
    }
    tx.commit().map_err(err)
}

pub fn write(dir: &Path, markdown: bool, contents: &str) -> Result<String, String> {
    let name = if markdown { "CREDITS.md" } else { "CREDITS.txt" };
    let dest = crate::free_path(dir, name);
    let mut file = std::fs::File::create_new(&dest).map_err(err)?;
    if let Err(e) = file.write_all(contents.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = std::fs::remove_file(&dest);
        return Err(err(e));
    }
    Ok(dest.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup, packs};
    #[test]
    fn missing_documents_review_and_overrides_survive_a_backup() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("db");
        let mut conn = db::open(&file).unwrap();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [dir.path().display().to_string()])
            .unwrap();
        let doc = dir.path().join("license.txt");
        std::fs::write(&doc, "text").unwrap();
        let time = doc
            .metadata()
            .unwrap()
            .modified()
            .unwrap()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        conn.execute(
            "INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime) VALUES
            (1,1,'hero.png','hero.png','png','image',100,1),(2,1,'license.txt','license.txt','txt','text',4,?1)",
            [time],
        )
        .unwrap();
        let id = packs::create(
            &mut conn,
            1,
            "",
            &packs::Details {
                title: "Sprites".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let record = Record {
            pack_id: Some(id),
            license: "Custom".into(),
            attribution: "Author".into(),
            reviewed: true,
            tags: "forest".into(),
            document_id: Some(2),
            document_stamp: Some(time),
            document_size: Some(4),
            ..Default::default()
        };
        save(&mut conn, &record, false).unwrap();
        assert_eq!(list(&conn).unwrap(), [record]);
        let open_editor = list(&conn).unwrap().pop().unwrap();
        conn.execute("UPDATE assets SET replacement=-321 WHERE id=2", [])
            .unwrap();
        assert!(save(&mut conn, &open_editor, false).is_err());
        let after = list(&conn).unwrap().pop().unwrap();
        assert!(after.stale && !after.reviewed);
        assert_eq!(after.document_stamp, Some(time));
        conn.execute("UPDATE assets SET replacement=NULL WHERE id=2", [])
            .unwrap();
        let personal = Record {
            asset_id: Some(1),
            license: "Other".into(),
            ..Default::default()
        };
        save(&mut conn, &personal, false).unwrap();
        assert!(db::asset(&conn, 1).unwrap().tags.is_empty());
        let copy = backup::backup_to(&file, dir.path()).unwrap();
        let staged = dir.path().join("staged.db");
        backup::stage(&copy, &staged).unwrap();
        let mut restored = db::open(&staged).unwrap();
        assert_eq!(list(&restored).unwrap(), list(&conn).unwrap());
        conn.execute("UPDATE packs SET creator='New artist' WHERE id=?1", [id])
            .unwrap();
        assert!(
            !list(&conn)
                .unwrap()
                .iter()
                .find(|r| r.pack_id == Some(id))
                .unwrap()
                .reviewed
        );
        save(&mut restored, &personal, true).unwrap();
        std::fs::remove_file(doc).unwrap();
        let records = list(&restored).unwrap();
        assert_eq!(records.len(), 1);
        assert!(records[0].stale && !records[0].reviewed);
        restored.execute("DELETE FROM assets WHERE id=2", []).unwrap();
        assert!(list(&restored).unwrap()[0].stale);
        packs::remove(&restored, id).unwrap();
        assert!(list(&restored).unwrap().is_empty());
    }

    #[test]
    fn exports_never_replace_existing_credits() {
        let dir = tempfile::tempdir().unwrap();
        let first = write(dir.path(), true, "one").unwrap();
        let second = write(dir.path(), true, "two").unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read_to_string(first).unwrap(), "one");
        assert!(write(dir.path(), false, "txt").unwrap().ends_with("CREDITS.txt"));
    }
}
