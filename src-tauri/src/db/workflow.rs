//! Desktop release rehearsal using the same SQLite schema and backend commands
//! on each supported OS. All writes are confined to a temporary directory.
use crate::db::{self, SCHEMA};
use crate::{analysis, backup, copy, packs, projects, rights, scan};
use rusqlite::Connection;
use serde_json::{json, to_value};
use std::{
    fs,
    path::Path,
    sync::{Mutex, atomic::AtomicBool},
};

fn seed_legacy_database(path: &Path, source: &Path) {
    let old = Connection::open(path).unwrap();
    // v0.16.0 used these tables directly with user_version zero.
    old.execute_batch("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;")
        .unwrap();
    old.execute_batch(SCHEMA).unwrap();
    old.execute_batch(analysis::SCHEMA).unwrap();
    old.execute("INSERT INTO roots(id,path) VALUES(1,?1)", [source.to_str().unwrap()])
        .unwrap();
    old.execute_batch(
        "INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime)
        VALUES(42,1,'Mesh/Tile.obj','Tile.obj','obj','model',1,1);
        INSERT INTO asset_tags VALUES(42,'legacy');
        INSERT INTO asset_meta VALUES(42,5,'original asset');",
    )
    .unwrap();
    assert_eq!(db::schema_version(&old).unwrap(), 0);
}

fn export(db: &Mutex<Connection>, folder: &Path) -> (i64, i64) {
    let id = projects::register(&db.lock().unwrap(), folder.to_str().unwrap()).unwrap();
    projects::workspace::shortlist(&db.lock().unwrap(), id, &[42], true).unwrap();
    let plan = copy::model_plan(db, &[42], folder).unwrap();
    let token = plan.token.clone();
    let done = copy::execute_job(
        plan,
        folder,
        Some(token),
        Some("# Credits\n\nStudio Pine\n".into()),
        db,
        &AtomicBool::new(false),
    )
    .unwrap();
    assert!(done.failed.is_empty(), "{:?}", done.failed);
    assert_eq!(done.copied, 3);
    let receipts = to_value(projects::history(&db.lock().unwrap(), id, None).unwrap()).unwrap();
    let rows = receipts.as_array().unwrap();
    assert_eq!(rows.len(), 3);
    let model = rows.iter().find(|r| r["sourceId"] == 42).unwrap();
    let export_folder = folder.join("Mimikit export");
    assert_eq!(
        fs::read_to_string(export_folder.join("CREDITS.md")).unwrap(),
        "# Credits\n\nStudio Pine\n"
    );
    assert_eq!(
        image::image_dimensions(export_folder.join("Images/wood.png")).unwrap(),
        (2, 2)
    );
    (id, model["id"].as_i64().unwrap())
}

#[test]
fn legacy_pack_to_two_projects_survives_restore_and_offline_source() {
    let temp = tempfile::tempdir().unwrap();
    let base = temp.path();
    let live = base.join("library.db");
    let backups = base.join("backups");
    let source = base.join("Original pack");
    let a = base.join("First project");
    let b = base.join("Second project");
    let moved = base.join("Moved project");
    for dir in [&backups, &a, &b, &source.join("Mesh"), &source.join("Images")] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(
        source.join("Mesh/Tile.obj"),
        "mtllib Tile.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl wood\nf 1 2 3\n",
    )
    .unwrap();
    fs::write(source.join("Mesh/Tile.mtl"), "newmtl wood\nmap_Kd ../Images/wood.png\n").unwrap();
    image::RgbaImage::new(2, 2)
        .save(source.join("Images/wood.png"))
        .unwrap();
    seed_legacy_database(&live, &source);
    let mut conn = db::open_library(&live, Some(&backups)).unwrap();
    scan::tests::scan(&mut conn, 1, &source);
    assert_eq!(db::asset(&conn, 42).unwrap().rating, 5);
    let pack = packs::create(
        &mut conn,
        1,
        "",
        &packs::Details {
            title: "Wood".into(),
            creator: "Studio Pine".into(),
            ..Default::default()
        },
    )
    .unwrap();
    let record: rights::Record = serde_json::from_value(json!({
        "packId":pack,"license":"Fixture license","attribution":"Studio Pine","reviewed":true,"tags":"wood"
    }))
    .unwrap();
    rights::save(&mut conn, &record, false).unwrap();

    let db = Mutex::new(conn);
    let first = export(&db, &a);
    let second = export(&db, &b);
    fs::rename(&a, &moved).unwrap();
    assert!(projects::workspace::relink(&db.lock().unwrap(), first.0, moved.to_str().unwrap(), false).unwrap());
    let local = moved.join("Mimikit export/Mesh/Tile.obj");
    fs::write(&local, "local edits").unwrap();
    let saved = backup::backup_to(&live, &backups).unwrap();
    projects::forget(&db.lock().unwrap(), first.0).unwrap();
    db::set_note(&db.lock().unwrap(), 42, "after backup").unwrap();
    drop(db);
    fs::rename(&source, base.join("Offline")).unwrap();
    let staged = base.join("restore.db");
    backup::stage(&saved, &staged).unwrap();
    assert!(backup::apply_pending(&live, &staged, &backups).unwrap());
    assert!(!backup::apply_pending(&live, &staged, &backups).unwrap());

    let restored = db::open_library(&live, Some(&backups)).unwrap();
    db::validate(&restored).unwrap();
    assert_eq!(db::asset(&restored, 42).unwrap().tags, ["legacy"]);
    assert_eq!(db::notes(&restored).unwrap()[&42], "original asset");
    assert_eq!(rights::list(&restored).unwrap(), [record]);
    assert_eq!(projects::list(&restored).unwrap().len(), 2);
    for id in [first.0, second.0] {
        let items = projects::workspace::items(&restored, id, false).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].asset_id, Some(42));
        assert_eq!(projects::history(&restored, id, None).unwrap().len(), 3);
    }
    let db = Mutex::new(restored);
    for ((project, receipt), expected) in [(first, "changed"), (second, "matches")] {
        let result = projects::compare(&db, project, receipt).unwrap();
        assert_eq!(
            to_value(result).unwrap(),
            json!({"source":"unavailable","destination":expected})
        );
    }
    assert_eq!(fs::read_to_string(local).unwrap(), "local edits");
}
