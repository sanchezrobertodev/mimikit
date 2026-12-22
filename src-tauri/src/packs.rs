//! A folder is a discovery hint. Only the membership table determines which assets belong.
use crate::err;
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

pub const SCHEMA: &str = "
CREATE TABLE packs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL CHECK(length(trim(title)) > 0),
    creator TEXT NOT NULL,
    source_url TEXT NOT NULL,
    version TEXT NOT NULL,
    root_id INTEGER REFERENCES roots(id) ON DELETE SET NULL,
    folder TEXT NOT NULL,
    cover_id INTEGER REFERENCES assets(id) ON DELETE SET NULL
);
CREATE TABLE pack_assets (
    pack_id INTEGER NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
    asset_id INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    PRIMARY KEY (pack_id, asset_id)
);
CREATE INDEX pack_memberships ON pack_assets(asset_id);
";

#[derive(Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Details {
    pub title: String,
    pub creator: String,
    pub source_url: String,
    pub version: String,
    pub cover_id: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Pack {
    id: i64,
    #[serde(flatten)]
    details: Details,
    root_id: Option<i64>,
    folder: String,
    asset_ids: Vec<i64>,
}

pub fn list(conn: &Connection) -> rusqlite::Result<Vec<Pack>> {
    let mut members = conn.prepare("SELECT asset_id FROM pack_assets WHERE pack_id=?1 ORDER BY asset_id")?;
    let mut packs = conn.prepare(
        "SELECT id,title,creator,source_url,version,cover_id,root_id,folder
         FROM packs ORDER BY title COLLATE NOCASE,id",
    )?;
    packs
        .query_map([], |r| {
            let id = r.get(0)?;
            let asset_ids = members
                .query_map([id], |m| m.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            Ok(Pack {
                id,
                details: Details {
                    title: r.get(1)?,
                    creator: r.get(2)?,
                    source_url: r.get(3)?,
                    version: r.get(4)?,
                    cover_id: r.get(5)?,
                },
                root_id: r.get(6)?,
                folder: r.get(7)?,
                asset_ids,
            })
        })?
        .collect()
}

/// Snapshot all indexed descendants, including nested folders. Treat SQL wildcard
/// characters in a path literally and never read a user-supplied filesystem path.
pub fn create(conn: &mut Connection, root: i64, folder: &str, details: &Details) -> Result<i64, String> {
    if !folder.is_empty() && folder.split('/').any(|p| matches!(p, "" | "." | "..")) {
        return Err("Choose a folder in the library.".into());
    }
    let tx = conn.transaction().map_err(err)?;
    tx.execute(
        "INSERT INTO packs(title,creator,source_url,version,root_id,folder) VALUES(?1,'','','',?2,?3)",
        params![details.title, root, folder],
    )
    .map_err(err)?;
    let id = tx.last_insert_rowid();
    let count = tx
        .execute(
            "INSERT INTO pack_assets(pack_id,asset_id)
        SELECT ?1,id FROM available_assets WHERE root_id=?2 AND (?3='' OR substr(rel_path,1,length(?3)+1)=?3||'/')",
            params![id, root, folder],
        )
        .map_err(err)?;
    if count == 0 {
        return Err("Choose a folder with indexed files.".into());
    }
    update(&tx, id, details)?;
    tx.commit().map_err(err)?;
    Ok(id)
}

pub fn update(conn: &Connection, id: i64, d: &Details) -> Result<(), String> {
    if d.title.trim().is_empty() {
        return Err("Enter a pack title.".into());
    }
    let url = d.source_url.trim();
    if !url.is_empty() && !tauri::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
    {
        return Err("Enter an HTTP or HTTPS source URL.".into());
    }
    let n = conn
        .execute(
            "UPDATE packs SET title=?2,creator=?3,source_url=?4,version=?5,cover_id=?6
        WHERE id=?1 AND (?6 IS NULL OR cover_id=?6 OR EXISTS (
            SELECT 1 FROM pack_assets p JOIN available_assets a ON a.id=p.asset_id
            WHERE p.pack_id=?1 AND a.id=?6 AND a.kind='image'))",
            params![id, d.title.trim(), d.creator.trim(), url, d.version.trim(), d.cover_id],
        )
        .map_err(err)?;
    if n != 1 {
        return Err("Check the pack and choose a cover image from its contents.".into());
    }
    Ok(())
}

pub fn remove(conn: &Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM packs WHERE id=?1", [id])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{backup, db};

    fn fixture(conn: &Connection) {
        conn.execute_batch(
            "INSERT INTO roots(id,path) VALUES(1,'Art'),(2,'Other');
          INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime,missing_path) VALUES
          (1,1,'a%/nested/img.png','img.png','png','image',1,1,NULL),
          (2,1,'a%/info.txt','info.txt','txt','text',2,1,NULL),
          (3,1,'abc/unrelated.png','unrelated.png','png','image',3,1,NULL),
          (4,2,'a%/other.png','other.png','png','image',4,1,NULL),
          (5,1,'/missing/5','missing.png','png','image',5,1,'a%/missing.png');",
        )
        .unwrap();
    }

    #[test]
    fn snapshot_survives_a_move_and_backup_and_removal_only_deletes_pack_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("live.db");
        let mut conn = db::open(&file).unwrap();
        fixture(&conn);
        db::add_tag(&conn, &[1], "tree").unwrap();
        let c = db::create_collection(&conn, "Environment", None).unwrap();
        db::set_in_collection(&conn, c, &[1], true).unwrap();
        let mut d = Details {
            title: "Forest".into(),
            creator: "Artist".into(),
            version: "1.1".into(),
            source_url: "https://example.org".into(),
            cover_id: Some(1),
        };
        let id = create(&mut conn, 1, "a%", &d).unwrap();
        d.title = "Forest 2".into();
        update(&conn, id, &d).unwrap();
        conn.execute("UPDATE assets SET rel_path='moved/img.png' WHERE id=1", [])
            .unwrap();
        let packs = list(&conn).unwrap();
        assert_eq!(packs[0].asset_ids, [1, 2]);
        assert_eq!(packs[0].details, d);
        let backup = backup::backup_to(&file, dir.path()).unwrap();
        let staged = dir.path().join("staged.db");
        backup::stage(&backup, &staged).unwrap();
        let restored = db::open(&staged).unwrap();
        assert_eq!(list(&restored).unwrap(), packs);
        remove(&restored, id).unwrap();
        assert!(list(&restored).unwrap().is_empty());
        assert_eq!(db::asset(&restored, 1).unwrap().tags, ["tree"]);
        assert_eq!(db::collections(&restored).unwrap()[0].asset_ids, [1]);
    }

    #[test]
    fn invalid_covers_and_empty_folders_roll_back_and_overlapping_packs_are_independent() {
        let mut conn = db::open_memory();
        fixture(&conn);
        let mut d = Details {
            title: "Wood".into(),
            ..Default::default()
        };
        for folder in ["..", "a%/../", "nonexistent"] {
            assert!(create(&mut conn, 1, folder, &d).is_err())
        }
        for cover in [2, 3, 4, 5] {
            d.cover_id = Some(cover);
            assert!(create(&mut conn, 1, "a%", &d).is_err());
        }
        d.cover_id = Some(1);
        d.source_url = "file:///temp".into();
        assert!(create(&mut conn, 1, "a%", &d).is_err());
        assert!(list(&conn).unwrap().is_empty());
        d.source_url.clear();
        let parent = create(&mut conn, 1, "", &d).unwrap();
        create(&mut conn, 1, "a%/nested", &d).unwrap();
        assert_eq!(list(&conn).unwrap()[0].asset_ids, [1, 2, 3]);
        remove(&conn, parent).unwrap();
        assert_eq!(list(&conn).unwrap()[0].asset_ids, [1]);
        conn.execute("DELETE FROM assets WHERE id=1", []).unwrap();
        let pack = &list(&conn).unwrap()[0];
        assert_eq!(pack.details.cover_id, None);
        assert!(pack.asset_ids.is_empty());
    }
}
