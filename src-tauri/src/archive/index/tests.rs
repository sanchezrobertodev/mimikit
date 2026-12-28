use super::*;
use crate::{archive::tests::fixture, db, scan, watch};
use std::{
    fs,
    path::PathBuf,
    sync::{Arc, Mutex},
};

const STORE: rawzip::CompressionMethod = rawzip::CompressionMethod::STORE;

struct Library {
    cache: PathBuf,
    catalog: PathBuf,
    root: PathBuf,
    db: Mutex<Connection>,
    _dir: tempfile::TempDir,
}

impl Library {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("packs");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("keep.txt"), b"text").unwrap();
        let catalog = dir.path().join("library.db");
        let cache = dir.path().join("index.sqlite");
        let conn = db::open(&catalog).unwrap();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [root.to_str().unwrap()])
            .unwrap();
        Self {
            cache,
            catalog,
            root,
            db: Mutex::new(conn),
            _dir: dir,
        }
    }

    fn scan(&self) {
        assert!(
            scan::scan_root(&self.db, 1, &self.root, |_, _, _| {})
                .unwrap()
                .is_some()
        );
    }

    fn sync(&self, ids: Option<&[i64]>) -> bool {
        let sources = sources(&reader(&self.catalog).unwrap(), 1, ids).unwrap();
        let mut cache = writer(&self.cache).unwrap();
        prune(&cache, 1, &sources, ids).unwrap();
        let mut failed = false;
        for item in sources {
            failed |= item.update(&mut cache, ids.is_some(), &AtomicBool::new(false)).unwrap();
        }
        failed
    }

    fn find(&self, text: &str) -> Page {
        search(&self.cache, &self.catalog, text, "", None, &[]).unwrap()
    }
}

#[test]
fn pages_keep_ordinals_and_filter_folders_types_and_offline_roots() {
    let lib = Library::new();
    let mut files = vec![("Été/coin.PNG", b"a".as_slice(), STORE); PAGE + 1];
    files.extend([
        ("Été/bell.wav", b"b".as_slice(), STORE),
        (".hidden/coin.png", b"c", STORE),
        ("nested.zip", b"d", STORE),
    ]);
    fs::write(lib.root.join("Art.ZIP"), fixture(&files)).unwrap();
    lib.scan();
    assert!(!lib.sync(None));
    let first = lib.find("ÉTÉ/COIN");
    assert_eq!(first.hits.len(), PAGE);
    assert_eq!(first.skipped, 1);
    assert!(first.more);
    let end = first.hits.last().unwrap();
    let next = search(
        &lib.cache,
        &lib.catalog,
        "été",
        "image",
        Some((end.asset_id, end.ordinal)),
        &[],
    )
    .unwrap();
    assert_eq!(next.hits.len(), 1);
    assert_eq!(next.hits[0].ordinal, PAGE as i64);
    assert!(!next.more);
    assert_eq!(
        search(&lib.cache, &lib.catalog, "", "audio", None, &[])
            .unwrap()
            .hits
            .len(),
        1
    );
    assert!(
        search(&lib.cache, &lib.catalog, "", "", None, &[1])
            .unwrap()
            .hits
            .is_empty()
    );
    assert_eq!(lib.find("bell").hits.len(), 1);
    let mut cache = writer(&lib.cache).unwrap();
    let item = sources(&reader(&lib.catalog).unwrap(), 1, None).unwrap().pop().unwrap();
    item.update(&mut cache, false, &AtomicBool::new(false)).unwrap();
    assert_eq!(cache.total_changes(), 0, "warm repeat should not rewrite members");
}

#[test]
fn watcher_reports_same_stamp_zip_edits_even_without_a_catalog_write() {
    use notify_debouncer_full::notify::event::{EventKind, ModifyKind};
    let lib = Library::new();
    let path = lib.root.join("pack.zip");
    fs::write(&path, fixture(&[("old.png", b"a", STORE)])).unwrap();
    lib.scan();
    lib.sync(None);
    let hit = lib.find("old").hits.pop().unwrap();
    let when = fs::metadata(&path).unwrap().modified().unwrap();
    fs::write(&path, fixture(&[("new.png", b"b", STORE)])).unwrap();
    File::options()
        .write(true)
        .open(&path)
        .unwrap()
        .set_modified(when)
        .unwrap();
    let ids = watch::apply(
        &lib.db.lock().unwrap(),
        1,
        &lib.root,
        &EventKind::Modify(ModifyKind::Any),
        &[path],
    )
    .unwrap();
    assert_eq!(ids, [hit.asset_id]);
    lib.sync(Some(&ids));
    assert!(lib.find("old").hits.is_empty());
    assert_eq!(lib.find("new").hits.len(), 1);
}

#[test]
fn same_stamp_missed_replacement_paired_move_and_corrupt_replacement() {
    use notify_debouncer_full::notify::event::{EventKind, ModifyKind, RenameMode};
    let lib = Library::new();
    let path = lib.root.join("before.zip");
    fs::write(&path, fixture(&[("old.png", b"1", STORE)])).unwrap();
    lib.scan();
    lib.sync(None);
    let before = lib.find("old").hits.pop().unwrap();
    let when = fs::metadata(&path).unwrap().modified().unwrap();
    let replacement = lib.root.join("temp");
    fs::write(&replacement, fixture(&[("new.png", b"2", STORE)])).unwrap();
    File::options()
        .write(true)
        .open(&replacement)
        .unwrap()
        .set_modified(when)
        .unwrap();
    fs::rename(replacement, &path).unwrap();
    // No event, even the catalog still has the original stamps.
    lib.sync(None);
    assert!(lib.find("old").hits.is_empty());
    let new = lib.find("new").hits.pop().unwrap();
    assert_ne!(new.revision, before.revision);
    let moved = lib.root.join("after.zip");
    fs::rename(&path, &moved).unwrap();
    let ids = watch::apply(
        &lib.db.lock().unwrap(),
        1,
        &lib.root,
        &EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
        &[path, moved.clone()],
    )
    .unwrap();
    lib.scan();
    assert!(lib.find("new").hits.is_empty());
    lib.sync(Some(&ids));
    let renamed = lib.find("new").hits.pop().unwrap();
    assert_eq!(renamed.asset_id, new.asset_id);
    assert_eq!(renamed.container, "after.zip");
    fs::write(moved, b"broken").unwrap();
    lib.scan();
    assert!(lib.sync(None));
    assert!(lib.find("new").hits.is_empty());
}

#[test]
fn cancellation_inside_a_transaction_restart_rebuild_and_removal() {
    use rusqlite::functions::FunctionFlags;
    let lib = Library::new();
    let path = lib.root.join("pack.zip");
    fs::write(&path, fixture(&vec![("sprite.png", b"x".as_slice(), STORE); 10_000])).unwrap();
    lib.scan();
    let mut cache = writer(&lib.cache).unwrap();
    let item = sources(&reader(&lib.catalog).unwrap(), 1, None).unwrap().pop().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    cache
        .create_scalar_function("cancel_test", 0, FunctionFlags::SQLITE_UTF8, move |_| {
            flag.store(true, Ordering::Relaxed);
            Ok(1)
        })
        .unwrap();
    cache.execute_batch("CREATE TEMP TRIGGER stop_midway AFTER INSERT ON members WHEN new.ordinal=4999 BEGIN SELECT cancel_test(); END;").unwrap();
    item.update(&mut cache, false, &stop).unwrap();
    assert!(stop.load(Ordering::Relaxed));
    drop(cache);
    assert!(lib.find("sprite").hits.is_empty());
    lib.sync(None);
    let mut cache = writer(&lib.cache).unwrap();
    item.update(&mut cache, true, &AtomicBool::new(false)).unwrap();
    let count = || {
        cache
            .query_row("SELECT count(*) FROM members", [], |r| r.get::<_, i64>(0))
            .unwrap()
    };
    assert_eq!(count(), 10_000);
    assert_eq!(db::assets(&lib.db.lock().unwrap(), None).unwrap().len(), 2);
    fs::remove_file(path).unwrap();
    lib.scan();
    assert!(lib.find("sprite").hits.is_empty());
    lib.sync(None);
    assert_eq!(count(), 0);
    assert!(
        crate::maintenance::Maintenance::default()
            .count(&lib.db.lock().unwrap())
            .unwrap()
            <= 1
    );
}
