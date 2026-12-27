use super::*;
use std::{fs, time::Instant};

struct Library {
    db: Mutex<Connection>,
    scans: Mutex<HashSet<i64>>,
    state: Maintenance,
    root: PathBuf,
    dir: tempfile::TempDir,
}

impl Library {
    fn new(scale: i64) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("Source");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("keep.txt"), "original source").unwrap();
        fs::create_dir(dir.path().join("backups")).unwrap();
        let conn = db::open(&dir.path().join("asset-den.db")).unwrap();
        crate::performance::fixture(&conn, scale);
        conn.execute("UPDATE roots SET path=?1 WHERE id=2", [root.display().to_string()])
            .unwrap();
        let state = Maintenance::default();
        state.complete.lock().unwrap().insert(2, identity(&root).unwrap());
        Self {
            db: Mutex::new(conn),
            scans: Mutex::default(),
            state,
            root,
            dir,
        }
    }
    fn edit(&self, sql: &str) {
        self.db.lock().unwrap().execute_batch(sql).unwrap();
    }
    fn count(&self) -> usize {
        self.state.count(&self.db.lock().unwrap()).unwrap()
    }
    fn selection(&self) -> Selection {
        Selection {
            filter: Filter::default(),
            revision: revision(&self.db.lock().unwrap()).unwrap(),
            all: true,
            ids: vec![],
        }
    }
    fn preview(&self) -> Preview {
        self.state.preview(&self.db, &self.scans, self.selection()).unwrap()
    }
    fn apply(&self, p: &Preview) -> Result<Outcome, String> {
        self.state.apply(&self.db, &self.scans, &p.token, self.dir.path())
    }
}

#[test]
fn visibility_filters_cursor_and_exact_selection() {
    let lib = Library::new(1);
    assert_eq!(lib.count(), 137);
    lib.edit("UPDATE assets SET missing_path='.cache/ignored.png' WHERE id=244");
    assert_eq!(lib.count(), 136);
    let first = page(&lib.db.lock().unwrap(), Filter::default(), None).unwrap();
    assert_eq!(first.rows.len(), 50);
    assert_eq!(first.rows[0].id, 245);
    let second = page(&lib.db.lock().unwrap(), Filter::default(), first.next).unwrap();
    assert_eq!(second.rows[0].id, 295);
    let mut s = lib.selection();
    s.filter = Filter {
        root: Some(2),
        protected: Some(true),
        query: "ART/380".into(),
    };
    let p = lib.state.preview(&lib.db, &lib.scans, s).unwrap();
    assert_eq!((p.summary.selected, p.summary.protected), (1, 1));
    assert!(lib.apply(&p).is_err());
    let mut s = lib.selection();
    s.ids = vec![245, 295];
    s.all = false;
    let p = lib.state.preview(&lib.db, &lib.scans, s).unwrap();
    assert_eq!(lib.apply(&p).unwrap().removed, 2);
    let mut s = lib.selection();
    s.ids = vec![246, 296];
    let p = lib.state.preview(&lib.db, &lib.scans, s).unwrap();
    assert_eq!(lib.apply(&p).unwrap().removed, 131);
    assert_eq!(lib.count(), 3);
    assert!(
        lib.db
            .lock()
            .unwrap()
            .prepare("SELECT 1 FROM assets WHERE id=244")
            .unwrap()
            .exists([])
            .unwrap()
    );
}

#[test]
fn relationships_and_pending_work_survive() {
    let lib = Library::new(1);
    lib.edit(
        "UPDATE assets SET favorite=1 WHERE id=244;
        INSERT INTO asset_meta(asset_id,note) VALUES(245,'note');
        INSERT INTO asset_tags VALUES(246,'tag');
        INSERT INTO tag_suggestions VALUES(247,'suggestion');
        INSERT INTO sprite_sheets VALUES(248,2,2,12);
        INSERT INTO collections(id,name) VALUES(1,'Saved');
        INSERT INTO collection_assets VALUES(1,249);
        INSERT INTO packs(id,title,creator,source_url,version,folder,cover_id) VALUES(1,'Pack','','','','',250);
        INSERT INTO pack_assets VALUES(1,251);
        INSERT INTO licenses(asset_id,license,attribution,reviewed,tags,document_id) VALUES(252,'test','',0,'',253);
        INSERT INTO projects(id,path) VALUES(1,'Project');
        INSERT INTO project_assets VALUES(1,254);
        INSERT INTO export_receipts(asset_id,source_id,source_path,destination,relative_path,fingerprint)
          VALUES(255,256,'file','target','rel','digest');
        INSERT INTO pending_duplicates VALUES(257,258,'a','b','hash');
        INSERT INTO ai_tags VALUES(259,'tag');
        INSERT INTO ai_batches(id,model,created,items) VALUES('todo','test',1,'{\"k\":[[260,1,1]]}');",
    );
    let p = lib.preview();
    assert_eq!(p.summary.protected, 18);
    assert_eq!(lib.apply(&p).unwrap().removed, 119);
    assert_eq!(lib.count(), 18);
    assert_eq!(lib.preview().summary.protected, 18);
}

#[test]
fn incomplete_offline_reappeared_and_uncertain_paths_stay() {
    let lib = Library::new(1);
    lib.scans.lock().unwrap().insert(2);
    assert_eq!(lib.preview().summary.unavailable, 136);
    lib.scans.lock().unwrap().clear();
    lib.state.complete.lock().unwrap().clear();
    assert_eq!(lib.preview().summary.unavailable, 136);
    lib.state
        .complete
        .lock()
        .unwrap()
        .insert(2, identity(&lib.root).unwrap());
    let p = lib.preview();
    fs::create_dir(lib.root.join("art")).unwrap();
    fs::write(lib.root.join("art/244.png"), "returned").unwrap();
    assert!(lib.apply(&p).is_err());
    lib.edit("UPDATE assets SET missing_path='keep.txt/child' WHERE id=245");
    assert_eq!(lib.preview().summary.unavailable, 2);
    let p = lib.preview();
    fs::rename(&lib.root, lib.dir.path().join("offline")).unwrap();
    assert!(lib.apply(&p).is_err());
    assert_eq!(lib.preview().summary.eligible, 0);
    assert_eq!(lib.count(), 137);
}

#[test]
fn cancellation_stale_preview_backup_and_transaction_failure_are_safe() {
    let lib = Library::new(1);
    let p = lib.preview();
    lib.state.cancel(&p.token);
    assert!(lib.apply(&p).is_err());
    let p = lib.preview();
    lib.edit("UPDATE assets SET favorite=1 WHERE id=244");
    assert!(lib.apply(&p).is_err());
    let p = lib.preview();
    fs::remove_dir(lib.dir.path().join("backups")).unwrap();
    assert!(lib.apply(&p).is_err());
    fs::create_dir(lib.dir.path().join("backups")).unwrap();
    lib.edit(
        "CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON assets WHEN OLD.id=300
              BEGIN SELECT RAISE(ABORT,'simulated disk full'); END;",
    );
    let p = lib.preview();
    assert!(lib.apply(&p).is_err());
    assert!(lib.apply(&p).is_err());
    assert_eq!(lib.count(), 137);
}

fn round_trip(scale: i64) {
    let lib = Library::new(scale);
    let source = || crate::dupes::hash_file(&lib.root.join("keep.txt")).unwrap();
    let original = source();
    let t = Instant::now();
    assert_eq!(lib.count(), 137 * scale as usize);
    let cold = t.elapsed();
    let t = Instant::now();
    assert_eq!(lib.count(), 137 * scale as usize);
    let warm = t.elapsed();
    let t = Instant::now();
    let p = lib.preview();
    let preview = t.elapsed();
    assert_eq!(p.summary.eligible, 137 * scale as usize - 1);
    let t = Instant::now();
    let result = lib.apply(&p).unwrap();
    println!(
        "cold={cold:?} warm={warm:?} preview={preview:?} backup_and_apply={:?} {:?}",
        t.elapsed(),
        p.summary
    );
    assert_eq!(lib.count(), 1);
    assert_eq!(lib.preview().summary.protected, 1);
    assert_eq!(source(), original);
    let pending = lib.dir.path().join("restore.db");
    backup::stage(&result.backup, &pending).unwrap();
    drop(lib.db);
    let path = lib.dir.path().join("asset-den.db");
    assert!(backup::apply_pending(&path, &pending, &lib.dir.path().join("backups")).unwrap());
    let reopened = db::open(&path).unwrap();
    assert_eq!(Maintenance::default().count(&reopened).unwrap(), p.summary.selected);
    assert_eq!(source(), original);
    println!("Verified restore and source digest {original}");
}

#[test]
fn invalid_backup_and_a_path_returning_during_delete_both_abort() {
    let lib = Library::new(1);
    lib.edit("PRAGMA foreign_keys=OFF; INSERT INTO asset_tags VALUES(999,'orphan'); PRAGMA foreign_keys=ON;");
    assert!(lib.apply(&lib.preview()).is_err());
    assert_eq!(lib.count(), 137);
    lib.edit("DELETE FROM asset_tags WHERE asset_id=999");
    let art = lib.root.join("art");
    lib.db
        .lock()
        .unwrap()
        .create_scalar_function("return_file", 0, FunctionFlags::SQLITE_UTF8, move |_| {
            fs::create_dir_all(&art).unwrap();
            fs::write(art.join("244.png"), "back").unwrap();
            Ok(1)
        })
        .unwrap();
    lib.edit("CREATE TEMP TRIGGER on_delete AFTER DELETE ON assets WHEN OLD.id=300 BEGIN SELECT return_file(); END;");
    assert!(lib.apply(&lib.preview()).is_err());
    assert_eq!(lib.count(), 137);
    assert_eq!(lib.preview().summary.unavailable, 1);
}

#[test]
fn cleanup_restores_with_source_intact() {
    round_trip(1)
}

#[test]
#[ignore = "380k generated library with 137k missing files"]
fn large_missing_cleanup() {
    round_trip(1000)
}
