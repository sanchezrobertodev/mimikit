use super::*;
use crate::scan::recovery;
use std::fs;

struct Library {
    temp: tempfile::TempDir,
    root: PathBuf,
    db: Mutex<Connection>,
}

impl Library {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("Assets");
        fs::create_dir(&root).unwrap();
        let conn = db::open_memory();
        conn.execute("INSERT INTO roots VALUES(1,?1)", [root.to_str().unwrap()])
            .unwrap();
        Self {
            temp,
            root,
            db: Mutex::new(conn),
        }
    }

    fn add(&self, rel: &str, bytes: &str) -> i64 {
        let path = self.root.join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, bytes).unwrap();
        self.refresh(&path);
        self.db
            .lock()
            .unwrap()
            .query_row("SELECT id FROM available_assets WHERE rel_path=?1", [rel], |r| r.get(0))
            .unwrap()
    }

    fn refresh(&self, path: &Path) {
        scan::refresh_path(&self.db.lock().unwrap(), 1, &self.root, path, &mut vec![]).unwrap();
    }

    fn drop_folder(&self, folder: &str) {
        let source = self.root.join(folder);
        fs::rename(&source, self.temp.path().join("Removed")).unwrap();
        self.refresh(&source);
    }

    fn missing(&self) -> Vec<Missing> {
        list(&self.db.lock().unwrap()).unwrap()
    }
    fn plan(&self, folder: &str, target: &Path) -> (Preview, Plan) {
        preview(&self.db, &Pending::default(), 1, folder, target, self.missing()).unwrap()
    }
}

#[test]
fn scope_uses_path_boundaries_and_never_escapes_the_selected_directory() {
    assert_eq!(suffix("art/a/hero.png", "art"), Some("a/hero.png"));
    assert_eq!(suffix("art/a/hero.png", ""), Some("art/a/hero.png"));
    assert_eq!(suffix("art-backup/hero.png", "art"), None);
    assert_eq!(suffix("artwork/hero.png", "art"), None);
    for path in ["art/../secrets.txt", "art/./a", "art//file", "art/", "/abs"] {
        assert_eq!(suffix(path, "art"), None);
    }
    #[cfg(windows)]
    for path in [r"art/D:\private.txt", r"art/..\outside.png", r"art/\\host\share"] {
        assert_eq!(suffix(path, "art"), None);
    }
}

#[test]
fn ignore_is_reversible_survives_reopen_and_only_affects_the_reviewed_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("library.db");
    let mut conn = db::open(&path).unwrap();
    conn.execute_batch(
        "INSERT INTO roots VALUES (1,'assets');
        WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<1250)
        INSERT INTO assets(id,root_id,rel_path,missing_path,name,ext,kind,size,mtime,seen)
        SELECT i,1,'/missing/'||i,'Art/'||i||'.png','sprite.png','png','image',4,0,9007199254740995+i FROM numbers;
        INSERT INTO asset_meta(asset_id,rating,note) VALUES(1,5,'preserved');",
    )
    .unwrap();
    let snapshot = list(&conn).unwrap();
    assert_eq!(snapshot.len(), 1250);
    conn.execute_batch(
        "UPDATE assets SET missing_path=NULL,rel_path='found.png' WHERE id=2;
        UPDATE assets SET seen=seen+1 WHERE id=3;
        UPDATE assets SET missing_path='Art-old/file.png' WHERE id=4;
        INSERT INTO assets(root_id,rel_path,missing_path,name,ext,kind,size,mtime)
        VALUES(1,'/missing/1251','Art/new.png','new.png','png','image',4,0);",
    )
    .unwrap();
    assert_eq!(recovery::set_ignored(&mut conn, &snapshot, true).unwrap(), 1247);
    assert_eq!(recovery::set_ignored(&mut conn, &snapshot, true).unwrap(), 0);
    drop(conn);
    let mut conn = db::open(&path).unwrap();
    let all = list(&conn).unwrap();
    assert_eq!(all.iter().filter(|r| r.ignored).count(), 1247);
    assert!(all.iter().filter(|r| [3, 4, 1251].contains(&r.id)).all(|r| !r.ignored));
    assert_eq!(recovery::set_ignored(&mut conn, &all, false).unwrap(), 1247);
    assert_eq!(
        conn.query_row("SELECT note FROM asset_meta WHERE asset_id=1", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "preserved"
    );
    assert!(db::asset(&conn, 2).is_ok());
}

#[test]
fn forget_only_removes_selected_unchanged_records_and_their_metadata() {
    let lib = Library::new();
    let first = lib.add("old/a.txt", "first");
    let second = lib.add("old/sub/b.txt", "second");
    let retained = lib.add("old/keep.txt", "keep");
    let live = lib.add("old-backup/keep.txt", "outside");
    db::add_tag(&lib.db.lock().unwrap(), &[first, second, retained, live], "keep me").unwrap();
    lib.drop_folder("old");
    let mut conn = lib.db.lock().unwrap();
    let mut selected = list(&conn).unwrap();
    selected.retain(|file| file.id != retained);
    assert_eq!(recovery::set_ignored(&mut conn, &selected, true).unwrap(), 2);
    assert_eq!(recovery::forget(&mut conn, &selected).unwrap(), 0);
    let mut ignored: Vec<_> = list(&conn).unwrap().into_iter().filter(|file| file.ignored).collect();
    ignored.push(ignored[0].clone());
    assert_eq!(recovery::forget(&mut conn, &ignored).unwrap(), 2);
    assert_eq!(recovery::forget(&mut conn, &ignored).unwrap(), 0);
    assert_eq!(list(&conn).unwrap()[0].id, retained);
    let owners: Vec<i64> = conn
        .prepare("SELECT asset_id FROM asset_tags ORDER BY asset_id")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(owners, [retained, live]);
    assert_eq!(
        fs::read_to_string(lib.root.join("old-backup/keep.txt")).unwrap(),
        "outside"
    );
    assert_eq!(
        fs::read_to_string(lib.temp.path().join("Removed/a.txt")).unwrap(),
        "first"
    );
}

#[test]
fn forget_across_pages_skips_changed_and_new_losses_and_rolls_back_on_error() {
    let mut conn = db::open_memory();
    conn.execute_batch(
        "INSERT INTO roots VALUES (1,'assets');
        WITH RECURSIVE numbers(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM numbers WHERE i<1100)
        INSERT INTO assets(id,root_id,rel_path,missing_path,name,ext,kind,size,mtime,seen)
        SELECT i,1,'/missing/'||i,'Art/'||i||'.png','sprite.png','png','image',4,0,9007199254740995+i FROM numbers;",
    )
    .unwrap();
    let reviewed = list(&conn).unwrap();
    conn.execute_batch(
        "UPDATE assets SET missing_path=NULL,rel_path='found.png' WHERE id=1;
        UPDATE assets SET seen=seen+1 WHERE id=2;
        UPDATE assets SET missing_path='Art-old/file.png' WHERE id=3;
        INSERT INTO assets(root_id,rel_path,missing_path,name,ext,kind,size,mtime)
        VALUES(1,'/missing/1101','Art/new.png','new.png','png','image',4,0);
        CREATE TRIGGER abort_forget BEFORE DELETE ON assets WHEN OLD.id=999
        BEGIN SELECT RAISE(ABORT,'injected failure'); END;",
    )
    .unwrap();
    assert!(recovery::forget(&mut conn, &reviewed).is_err());
    assert_eq!(list(&conn).unwrap().len(), 1100);
    conn.execute_batch("DROP TRIGGER abort_forget").unwrap();
    assert_eq!(recovery::forget(&mut conn, &reviewed).unwrap(), 1097);
    assert!(db::asset(&conn, 1).is_ok());
    let remaining: HashSet<_> = list(&conn).unwrap().into_iter().map(|file| file.id).collect();
    assert_eq!(remaining, HashSet::from([2, 3, 1101]));
}

#[test]
fn automatic_recovery_clears_ignore_before_the_next_loss() {
    let lib = Library::new();
    let id = lib.add("old/hero.txt", "a distinct file");
    lib.drop_folder("old");
    let first = lib.missing();
    recovery::set_ignored(&mut lib.db.lock().unwrap(), &first, true).unwrap();
    let old = lib.root.join("old");
    fs::rename(lib.temp.path().join("Removed"), &old).unwrap();
    lib.refresh(&old);
    assert!(lib.missing().is_empty());
    lib.drop_folder("old");
    let again = lib.missing();
    assert_eq!(again[0].id, id);
    assert!(!again[0].ignored);
    assert_ne!(again[0].revision, first[0].revision);
    assert_eq!(
        recovery::set_ignored(&mut lib.db.lock().unwrap(), &first, true).unwrap(),
        0
    );
}

#[test]
fn indexed_relink_preserves_edits_and_handles_equal_names_in_different_subfolders() {
    let lib = Library::new();
    let idle = lib.add("原文件/待机/hero.txt", "stand");
    let run = lib.add("原文件/run/hero.txt", "running");
    {
        let conn = lib.db.lock().unwrap();
        db::set_favorite(&conn, &[idle], true).unwrap();
        db::add_tag(&conn, &[idle], "hero").unwrap();
        db::set_note(&conn, idle, "keep this note").unwrap();
        db::set_rating(&conn, &[idle], 5).unwrap();
        db::set_hidden(&conn, &[run], true).unwrap();
        let c = db::create_collection(&conn, "characters", None).unwrap();
        db::set_in_collection(&conn, c, &[idle, run], true).unwrap();
    }
    lib.drop_folder("原文件");
    let a = lib.add("新%_目录/待机/hero.txt", "stand");
    let b = lib.add("新%_目录/run/hero.txt", "running");
    let (report, plan) = lib.plan("原文件", &lib.root.join("新%_目录"));
    assert!(!report.adds_root);
    assert!(report.rows.iter().all(|r| r.status == Status::Matched));
    assert_eq!(lib.missing().len(), 2);
    let result = plan
        .apply(&lib.db, &[idle, run, idle, 999], |conn, ids| {
            let (updated, removed) = db::delta(conn, ids).unwrap();
            assert_eq!(updated.len(), 2);
            assert_eq!(removed, [a, b]);
        })
        .unwrap();
    assert_eq!(result.count, 2);
    assert!(result.scan.is_none());
    assert!(lib.missing().is_empty());
    let conn = lib.db.lock().unwrap();
    let file = db::asset(&conn, idle).unwrap();
    assert_eq!(file.rel_path, "新%_目录/待机/hero.txt");
    assert!(file.favorite && file.rating == 5 && file.tags == ["hero"]);
    assert_eq!(db::notes(&conn).unwrap()[&idle], "keep this note");
    assert_eq!(db::collections(&conn).unwrap()[0].asset_ids.len(), 2);
    let hidden = db::asset(&conn, run).unwrap();
    assert!(hidden.hidden);
    assert_eq!(fs::read_to_string(hidden.path).unwrap(), "running");
    assert_eq!(fs::read_to_string(file.path).unwrap(), "stand");
}

#[test]
fn an_external_directory_is_only_added_with_a_confirmed_match() {
    let lib = Library::new();
    let hero = lib.add("old/hero.txt", "123");
    let skipped = lib.add("old/idle.txt", "456");
    lib.drop_folder("old");
    let external = lib.temp.path().join("outside");
    fs::create_dir(&external).unwrap();
    fs::write(external.join("hero.txt"), "123").unwrap();
    fs::write(external.join("idle.txt"), "456").unwrap();
    fs::write(external.join("other.txt"), "new").unwrap();
    let first = lib.missing();
    recovery::set_ignored(&mut lib.db.lock().unwrap(), &first, true).unwrap();
    let (report, plan) = lib.plan("old", &external);
    assert!(report.adds_root);
    assert_eq!(db::roots(&lib.db.lock().unwrap()).unwrap().len(), 1);
    let none = plan.apply(&lib.db, &[], |_, _| panic!("no delta")).unwrap();
    assert!(!none.added);
    assert_eq!(db::roots(&lib.db.lock().unwrap()).unwrap().len(), 1);
    let (_, plan) = lib.plan("old", &external);
    let result = plan.apply(&lib.db, &[hero], |_, ids| assert_eq!(ids, [hero])).unwrap();
    assert!(result.added);
    let root = result.scan.unwrap();
    assert_eq!(
        scan::scan_root(&lib.db, root.id, Path::new(&root.path), |_, _, _| {}).unwrap(),
        Some(3)
    );
    let left = lib.missing();
    assert!(left.len() == 1 && left[0].id == skipped && left[0].ignored);
    let conn = lib.db.lock().unwrap();
    assert_eq!(db::asset(&conn, hero).unwrap().root_id, root.id);
    assert_eq!(db::assets(&conn, None).unwrap().len(), 3);
    assert!(
        !conn
            .query_row("SELECT missing_ignored FROM assets WHERE id=?1", [hero], |r| r
                .get::<_, bool>(0))
            .unwrap()
    );
}

#[test]
fn preview_explains_failures_and_commit_rechecks_targets_and_sources() {
    let lib = Library::new();
    for name in [
        "missing",
        "wrong-size",
        "digest",
        "edited",
        "hidden",
        "after",
        "vanish",
        "new-edit",
        "new-state",
        "good",
    ] {
        lib.add(&format!("old/{name}.txt"), name);
    }
    lib.drop_folder("old");
    let target = lib.root.join("dest");
    let sources = lib.missing();
    let id = |name: &str| {
        sources
            .iter()
            .find(|s| s.rel_path == format!("old/{name}.txt"))
            .unwrap()
            .id
    };
    lib.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE assets SET hash=?1 WHERE id=?2",
            params![blake3::hash(b"digest").to_hex().to_string(), id("digest")],
        )
        .unwrap();
    let mut dest = HashMap::new();
    for name in [
        "wrong-size",
        "digest",
        "edited",
        "hidden",
        "after",
        "vanish",
        "new-edit",
        "new-state",
        "good",
    ] {
        let value = match name {
            "wrong-size" => "?",
            "digest" => "abcdef",
            _ => name,
        };
        dest.insert(name, lib.add(&format!("dest/{name}.txt"), value));
    }
    {
        let conn = lib.db.lock().unwrap();
        db::set_note(&conn, dest["edited"], "do not overwrite").unwrap();
        db::set_hidden(&conn, &[dest["hidden"]], true).unwrap();
    }
    let (report, plan) = lib.plan("old", &target);
    let status = |name: &str| &report.rows.iter().find(|r| r.id == id(name)).unwrap().status;
    assert_eq!(status("missing"), &Status::NotFound);
    for name in ["wrong-size", "digest"] {
        assert_eq!(status(name), &Status::Different);
    }
    for name in ["edited", "hidden"] {
        assert_eq!(status(name), &Status::Protected);
    }
    fs::write(target.join("after.txt"), "changed after preview").unwrap();
    fs::remove_file(target.join("vanish.txt")).unwrap();
    db::set_rating(&lib.db.lock().unwrap(), &[dest["new-edit"]], 3).unwrap();
    let one = lib.missing().into_iter().find(|s| s.id == id("new-state")).unwrap();
    recovery::set_ignored(&mut lib.db.lock().unwrap(), &[one], true).unwrap();
    let ids = sources.iter().map(|s| s.id).collect::<Vec<_>>();
    let result = plan.apply(&lib.db, &ids, |_, _| {}).unwrap();
    assert_eq!(result.count, 1);
    let conn = lib.db.lock().unwrap();
    assert_eq!(db::asset(&conn, id("good")).unwrap().rel_path, "dest/good.txt");
    assert_eq!(db::notes(&conn).unwrap()[&dest["edited"]], "do not overwrite");
    assert_eq!(db::asset(&conn, dest["new-edit"]).unwrap().rating, 3);
    assert_eq!(list(&conn).unwrap().len(), 9);
}

#[test]
fn collisions_cannot_be_resolved_by_hiding_a_duplicate_from_the_preview() {
    let lib = Library::new();
    lib.add("old/hero.txt", "same");
    lib.drop_folder("old");
    lib.add("dest/hero.txt", "same");
    lib.db
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO assets(id,root_id,rel_path,missing_path,name,ext,kind,size,mtime,missing_ignored)
         VALUES(44,1,'/missing/44','old/hero.txt','hero.txt','txt','text',4,1,1);",
        )
        .unwrap();
    let selected = lib.missing().into_iter().filter(|s| !s.ignored).collect();
    let pending = Pending::default();
    let (summary, plan) = preview(&lib.db, &pending, 1, "old", &lib.root.join("dest"), selected).unwrap();
    assert_eq!(summary.rows[0].status, Status::Ambiguous);
    assert!(plan.files.is_empty());
    pending.replace(plan).unwrap();
    assert!(pending.take(summary.ticket + 1).is_err());
    assert!(pending.take(summary.ticket).is_ok());
    assert!(pending.take(summary.ticket).is_err());
}

#[test]
fn canceled_preview_cannot_replace_a_newer_one_or_apply_after_cancellation() {
    let lib = Library::new();
    let id = lib.add("old/a.txt", "original");
    lib.drop_folder("old");
    lib.add("dest/a.txt", "original");
    lib.db
        .lock()
        .unwrap()
        .execute(
            "UPDATE assets SET hash=?1 WHERE id=?2",
            params![blake3::hash(b"original").to_hex().to_string(), id],
        )
        .unwrap();
    let pending = Pending::default();
    let inspect = || preview(&lib.db, &pending, 1, "old", &lib.root.join("dest"), lib.missing()).unwrap();
    let (first, stale_plan) = inspect();
    let (second, current) = inspect();
    assert_eq!(second.rows[0].status, Status::Verified);
    pending.replace(current).unwrap();
    assert!(pending.replace(stale_plan).is_err());
    assert!(pending.take(first.ticket).is_err());
    pending.clear();
    assert!(pending.take(second.ticket).is_err());
    assert_eq!(lib.missing().len(), 1);
}

#[test]
fn another_loss_at_the_same_path_after_preview_keeps_both_records_for_review() {
    let lib = Library::new();
    let id = lib.add("old/a.txt", "data");
    lib.drop_folder("old");
    lib.add("dest/a.txt", "data");
    let (_, plan) = lib.plan("old", &lib.root.join("dest"));
    lib.db
        .lock()
        .unwrap()
        .execute_batch(
            "INSERT INTO assets(id,root_id,rel_path,missing_path,name,ext,kind,size,mtime)
        VALUES(55,1,'/missing/55','old/a.txt','a.txt','txt','text',4,1);",
        )
        .unwrap();
    let result = plan.apply(&lib.db, &[id], |_, _| panic!("unexpected update")).unwrap();
    assert_eq!(result.count, 0);
    assert_eq!(lib.missing().len(), 2);
}

#[cfg(windows)]
#[test]
fn different_capitalization_never_bypasses_an_edited_target() {
    let lib = Library::new();
    lib.add("old/HERO.txt", "data");
    lib.drop_folder("old");
    let id = lib.add("dest/hero.txt", "data");
    db::set_favorite(&lib.db.lock().unwrap(), &[id], true).unwrap();
    let (report, plan) = lib.plan("old", &lib.root.join("dest"));
    assert!(matches!(report.rows[0].status, Status::Protected | Status::NotFound));
    assert!(plan.files.is_empty());
}

#[test]
fn failure_rolls_back_the_whole_batch_before_notifying() {
    let lib = Library::new();
    for name in ["a", "b"] {
        lib.add(&format!("old/{name}.txt"), name);
    }
    lib.drop_folder("old");
    for name in ["a", "b"] {
        lib.add(&format!("dest/{name}.txt"), name);
    }
    let original = lib.missing();
    let (_, plan) = lib.plan("old", &lib.root.join("dest"));
    lib.db.lock().unwrap().execute_batch("CREATE TRIGGER stop_second BEFORE UPDATE OF missing_path ON assets WHEN OLD.name='b.txt' BEGIN SELECT raise(ABORT,'test'); END;").unwrap();
    let ids = original.iter().map(|i| i.id).collect::<Vec<_>>();
    assert!(plan.apply(&lib.db, &ids, |_, _| panic!("no partial update")).is_err());
    assert_eq!(lib.missing(), original);
    assert_eq!(db::assets(&lib.db.lock().unwrap(), None).unwrap().len(), 2);
}
