use super::*;
use crate::{archive::tests::fixture, backup, copy, rights};
const STORE: rawzip::CompressionMethod = rawzip::CompressionMethod::STORE;
use std::fs;

#[test]
fn resume_after_restart_and_restore_without_zip_or_index() {
    let d = tempfile::tempdir().unwrap();
    let base = d.path().canonicalize().unwrap();
    let root = base.join("library");
    let dest = root.join("picked");
    fs::create_dir_all(&dest).unwrap();
    let path = base.join("library.db");
    let db = Mutex::new(db::open(&path).unwrap());
    db.lock()
        .unwrap()
        .execute("INSERT INTO roots VALUES(1,?1)", [root.to_str().unwrap()])
        .unwrap();
    let bytes = fixture(&[
        ("badge.png", b"gold", STORE),
        ("LICENSE.txt", b"Terms", STORE),
        ("COPYING", b"Other terms", STORE),
        ("readme.md", b"Creator: Studio", STORE),
    ]);
    fs::write(root.join("pack.zip"), bytes).unwrap();
    fs::write(dest.join("sibling"), b"existing").unwrap();
    scan::scan_root(&db, 1, &root, |_, _, _| {}).unwrap();
    let zip_id = db
        .lock()
        .unwrap()
        .query_row("SELECT id FROM assets WHERE name='pack.zip'", [], |r| r.get(0))
        .unwrap();
    let opened = Opened::load(zip_id, root.clone(), "pack.zip".into(), &AtomicBool::new(false)).unwrap();
    let r = db::root(&db.lock().unwrap(), 1).unwrap();
    for (n, content) in [b"gold".as_slice(), b"Terms"].iter().enumerate() {
        fs::write(dest.join(opened.zip.members()[n].name.as_ref()), content).unwrap();
        record(&db, "batch", &opened, &r, &dest, n, blake3::hash(content)).unwrap();
    }
    let pending = load(&db.lock().unwrap(), "batch").unwrap();
    assert!(pending.items.iter().all(|m| m.id.is_none()));
    let (docs, incomplete) = evidence(&db, &pending).unwrap();
    assert!(!incomplete);
    assert_eq!(docs.iter().filter(|d| d.license).count(), 2);
    assert_eq!(docs[2].text.as_deref(), Some("Creator: Studio"));
    drop(opened);
    drop(db);
    let db = Mutex::new(db::open(&path).unwrap());
    scan::scan_root(&db, 1, &root, |_, _, _| {}).unwrap();
    let found = load(&db.lock().unwrap(), "batch").unwrap();
    let ids: Vec<_> = found.items.iter().map(|m| m.id.unwrap()).collect();
    let input = Acceptance {
        details: packs::Details {
            title: "Forest".into(),
            creator: "Studio".into(),
            cover_id: Some(ids[0]),
            ..Default::default()
        },
        purchase: "order-PRIVATE".into(),
        license: "Custom".into(),
        attribution: "Studio".into(),
        document_id: Some(ids[1]),
        ids: ids.clone(),
    };
    fs::write(dest.join("badge.png"), b"fake").unwrap();
    assert_eq!(accept(&db, "batch", &input).unwrap_err(), STALE);
    assert!(packs::list(&db.lock().unwrap()).unwrap().is_empty());
    fs::write(dest.join("badge.png"), b"gold").unwrap();
    scan::scan_root(&db, 1, &root, |_, _, _| {}).unwrap();
    db.lock()
        .unwrap()
        .execute(
            "INSERT INTO licenses(asset_id,license,attribution,reviewed,tags)
        VALUES(?1,'Override','Edited',1,'')",
            [ids[0]],
        )
        .unwrap();
    let pack = accept(&db, "batch", &input).unwrap();
    assert!(accept(&db, "batch", &input).is_err());
    let public = serde_json::to_string(&packs::list(&db.lock().unwrap()).unwrap()).unwrap();
    assert!(!public.contains("PRIVATE"));
    assert_eq!(
        db.lock()
            .unwrap()
            .query_row("SELECT count(*) FROM pack_assets", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        2
    );
    let records = serde_json::to_value(rights::list(&db.lock().unwrap()).unwrap()).unwrap();
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["license"] == "Override" && l["reviewed"] == true)
    );
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["packId"] == pack && l["reviewed"] == false)
    );
    db.lock()
        .unwrap()
        .execute(
            "UPDATE licenses SET attribution='Revised',reviewed=1 WHERE pack_id=?1",
            [pack],
        )
        .unwrap();
    fs::write(
        root.join("pack.zip"),
        fixture(&[("readme.md", b"Creator: Someone else", STORE)]),
    )
    .unwrap();
    scan::scan_root(&db, 1, &root, |_, _, _| {}).unwrap();
    assert!(evidence(&db, &found).is_none());
    fs::remove_file(root.join("pack.zip")).unwrap();
    let backup = backup::backup_to(&path, &base).unwrap();
    let staged = base.join("restored.db");
    backup::stage(&backup, &staged).unwrap();
    let restored = Mutex::new(db::open(&staged).unwrap());
    let a = {
        let conn = restored.lock().unwrap();
        let (revision, note): (String, String) = conn
            .query_row(
                "SELECT revision,purchase FROM archive_imports WHERE pack_id=?1",
                [pack],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!((revision, note), (found.revision, input.purchase));
        assert_eq!(
            conn.query_row(
                "SELECT count(*) FROM archive_members WHERE asset_id IS NOT NULL",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
            2
        );
        assert_eq!(serde_json::to_string(&packs::list(&conn).unwrap()).unwrap(), public);
        assert!(
            serde_json::to_string(&rights::list(&conn).unwrap())
                .unwrap()
                .contains("Revised")
        );
        db::asset(&conn, ids[0]).unwrap()
    };
    let out = base.join("exports");
    fs::create_dir(&out).unwrap();
    let plan = copy::plan(&[a], &[ids[0]], &out, false).unwrap();
    let summary = copy::execute_job(plan, &out, None, None, &restored, &AtomicBool::new(false)).unwrap();
    assert_eq!(summary.copied, 1);
    assert_eq!(fs::read(out.join("badge.png")).unwrap(), b"gold");
    let receipt: String = restored
        .lock()
        .unwrap()
        .query_row("SELECT fingerprint FROM export_receipts", [], |r| r.get(0))
        .unwrap();
    assert_eq!(receipt, blake3::hash(b"gold").to_hex().as_str());
    fs::remove_file(dest.join("LICENSE.txt")).unwrap();
    let records = serde_json::to_value(rights::list(&restored.lock().unwrap()).unwrap()).unwrap();
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .any(|l| l["packId"] == pack && l["stale"] == true && l["reviewed"] == false)
    );
}
