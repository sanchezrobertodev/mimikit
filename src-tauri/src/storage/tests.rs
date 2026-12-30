use super::*;

pub(super) struct Fixture {
    _temp: tempfile::TempDir,
    pub base: PathBuf,
    pub data: PathBuf,
    pub source: PathBuf,
    pub target: PathBuf,
    pub db: Connection,
}

impl Fixture {
    pub fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().canonicalize().unwrap();
        let (base, data, source, target) = (
            path.join("cache"),
            path.join("data"),
            path.join("source"),
            path.join("dest"),
        );
        for d in [
            &base.join("thumbs"),
            &base.join("previews"),
            &data.join("backups"),
            &source,
            &target,
        ] {
            fs::create_dir_all(d).unwrap();
        }
        let db = db::open(&data.join("asset-den.db")).unwrap();
        db.execute("INSERT INTO roots(path) VALUES(?)", [source.to_string_lossy()])
            .unwrap();
        Self {
            _temp: temp,
            base,
            data,
            source,
            target,
            db,
        }
    }
    pub fn storage(&self) -> Storage {
        Storage::open(self.base.clone(), &self.data, &self.db).unwrap()
    }
    pub fn put(&self, n: u32) -> PathBuf {
        let out = self.base.join("thumbs").join(format!("{n:032x}.png"));
        fs::write(&out, [n as u8; 16]).unwrap();
        out
    }
}

#[test]
fn blender_stills_obey_cache_ownership_and_clear() {
    let f = Fixture::new();
    f.db.execute(
        "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime) VALUES(1,'item.blend','item.blend','blend','model',8,1)",
        [],
    ).unwrap();
    let name = thumbs::cache_name(&f.source.join("item.blend").to_string_lossy(), 8, 1);
    let out = f
        .base
        .join("previews")
        .join(format!("{}.blend.{:032x}.png", &name[..32], 1));
    fs::write(&out, [0; 16]).unwrap();
    assert!(!key(&format!("{}.blend.abc.png", &name[..32]), false));
    let entries = [Entry::read(&out, false).unwrap()];
    let token = entries[0].token.clone();
    assert!(catalog(&f.db, &entries, &HashMap::new()).unwrap().is_empty());
    let history = HashMap::from([(token.clone(), 42)]);
    assert_eq!(catalog(&f.db, &entries, &history).unwrap().get(&token), Some(&false));
    let mut generation = 0;
    assert_eq!(remove_batch(&f.storage(), &entries, Mode::Clear, &mut generation), 16);
    assert!(!out.exists());
}

#[test]
fn archive_cleanup_needs_a_valid_key_and_a_matching_history_record() {
    let f = Fixture::new();
    f.db.execute(
        "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime) VALUES(1,'art.zip','art.zip','zip','other',8,1)",
        [],
    )
    .unwrap();
    let name = thumbs::cache_name(&f.source.join("art.zip").to_string_lossy(), 8, 1);
    let out = f
        .base
        .join("thumbs")
        .join(format!("{}.zip.{:032x}.png", &name[..32], 1));
    fs::write(&out, [0; 16]).unwrap();
    assert!(!key(&format!("{}.zip.abc.png", &name[..32]), true));
    let entries = [Entry::read(&out, true).unwrap()];
    let token = entries[0].token.clone();
    assert!(catalog(&f.db, &entries, &HashMap::new()).unwrap().is_empty());
    let history = HashMap::from([(token.clone(), 42)]);
    assert_eq!(catalog(&f.db, &entries, &history).unwrap().get(&token), Some(&false));
    f.db.execute("UPDATE assets SET size=9", []).unwrap();
    assert!(catalog(&f.db, &entries, &history).unwrap().is_empty());
}

#[test]
fn selective_eviction_keeps_queued_thumbnail_lookups_valid() {
    let f = Fixture::new();
    let s = f.storage();
    let mut generation = 42;
    let queued = generation;
    for (i, mode) in [Mode::Trim, Mode::Orphans, Mode::Clear].into_iter().enumerate() {
        let entry = Entry::read(&f.put(i as u32), true).unwrap();
        assert_eq!(remove_batch(&s, &[entry], mode, &mut generation), 16);
        assert_eq!(queued == generation, mode != Mode::Clear);
    }
}

#[test]
fn newest_and_in_use_entries_survive_an_oldest_first_trim() {
    let f = Fixture::new();
    let s = f.storage();
    for i in 1..=5 {
        s.protect(&f.put(i));
    }
    let s = f.storage();
    let mut entries = s.inventory().unwrap();
    for entry in &mut entries {
        entry.used = fs::read(&entry.path).unwrap()[0] as u64;
    }
    let oldest = f.base.join("thumbs").join(format!("{:032x}.png", 1));
    s.protect(&oldest);
    let plan = plan(
        Mode::Trim,
        48,
        entries,
        &HashMap::new(),
        &history(&s.journal),
        &s.pins.lock().unwrap(),
    );
    assert_eq!(
        (plan.review.count, plan.review.bytes, plan.review.protected),
        (2, 32, 16)
    );
    assert_eq!(s.inventory().unwrap().len(), 5, "review is read only");
    assert_eq!(fs::read(&plan.files[0].path).unwrap()[0], 2);
    assert_eq!(fs::read(&plan.files[1].path).unwrap()[0], 3);
    s.protect(&plan.files[1].path);
    assert_eq!(remove(&s, &plan.files), 16);
    assert_eq!(remove(&s, &plan.files), 0);
    assert!(oldest.exists());
}

#[test]
fn orphan_review_keeps_missing_current_unrecognized_and_replaced_files() {
    let f = Fixture::new();
    let s = f.storage();
    let source = f.source.join("tile.png");
    fs::write(&source, "original").unwrap();
    let backup = f.data.join("backups/auto-test.db");
    fs::write(&backup, "metadata").unwrap();
    f.db.execute_batch(
        "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime,seen)
        VALUES(1,'tile.png','tile.png','png','image',8,1,1)",
    )
    .unwrap();
    let current = f
        .base
        .join("thumbs")
        .join(thumbs::cache_name(&source.to_string_lossy(), 8, 1));
    fs::write(&current, "current").unwrap();
    let wrong_type = f
        .base
        .join("previews")
        .join(current.file_name().unwrap())
        .with_extension("wav");
    fs::write(&wrong_type, "unrelated").unwrap();
    let foreign = f.put(8);
    let old = f.put(2);
    s.protect(&old);
    let nested = f.base.join("previews/sub");
    fs::create_dir(&nested).unwrap();
    fs::write(nested.join("keep.png"), "keep").unwrap();
    fs::write(f.base.join("thumbs/notes.txt"), "notes").unwrap();
    let s = f.storage();
    let review = |mode| {
        let entries = s.inventory().unwrap();
        let keys = catalog(&f.db, &entries, &HashMap::new()).unwrap();
        plan(mode, 0, entries, &keys, &history(&s.journal), &HashSet::new())
    };
    assert_eq!(review(Mode::Orphans).review.count, 1);
    assert_eq!(review(Mode::Clear).review.count, 2);
    f.db.execute("UPDATE assets SET missing_path=rel_path,rel_path='/missing/1'", [])
        .unwrap();
    let p = review(Mode::Clear);
    assert_eq!(p.review.count, 1);
    fs::write(&old, "replacement").unwrap();
    assert_eq!(remove(&s, &p.files), 0);
    assert!(old.exists() && foreign.exists() && current.exists() && wrong_type.exists());
    assert_eq!(fs::read(&source).unwrap(), b"original");
    assert_eq!(fs::read(&backup).unwrap(), b"metadata");
    assert_eq!(fs::read(nested.join("keep.png")).unwrap(), b"keep");
    assert_eq!(fs::read(f.base.join("thumbs/notes.txt")).unwrap(), b"notes");
}

#[test]
fn refuses_a_directory_swap_and_hard_links() {
    let f = Fixture::new();
    let s = f.storage();
    let file = f.put(42);
    let entry = Entry::read(&file, true).unwrap();
    let alias = f.source.join("keep.png");
    fs::hard_link(&file, &alias).unwrap();
    assert!(s.inventory().unwrap().is_empty());
    let old = f.base.join("old");
    fs::rename(f.base.join("thumbs"), &old).unwrap();
    fs::create_dir(f.base.join("thumbs")).unwrap();
    f.put(42);
    assert!(s.inventory().is_err());
    assert_eq!(remove(&s, &[entry]), 0);
    assert!(alias.is_file());
}

#[cfg(unix)]
#[test]
fn directory_links_are_never_followed() {
    let f = Fixture::new();
    let s = f.storage();
    fs::rename(f.base.join("thumbs"), f.base.join("old")).unwrap();
    std::os::unix::fs::symlink(&f.source, f.base.join("thumbs")).unwrap();
    assert!(s.inventory().is_err());
}

#[test]
fn no_vacuum_without_fragmentation_or_enough_space() {
    let f = Fixture::new();
    let path = f.data.join("asset-den.db");
    let backups = f.data.join("backups");
    assert!(compact(&f.db, &path, &backups, u64::MAX).is_err());
    f.db.execute_batch("CREATE TABLE scratch(b); INSERT INTO scratch VALUES(zeroblob(68157440)); DROP TABLE scratch;")
        .unwrap();
    assert!(space(&f.db).unwrap().1 >= 64 * MIB);
    assert_eq!(compact(&f.db, &path, &backups, 0).unwrap_err(), LOW_SPACE);
    assert_eq!(fs::read_dir(&backups).unwrap().count(), 0);
    assert!(compact(&f.db, &path, &backups, u64::MAX).unwrap() >= 64 * MIB);
    // SQLite can leave WAL and shared-memory sidecars after the integrity check.
    let copies: Vec<_> = fs::read_dir(backups)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|ext| ext == "db"))
        .collect();
    assert_eq!(copies.len(), 1);
    let saved = Connection::open_with_flags(&copies[0], OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(db::roots(&saved).unwrap()[0].path, f.source.to_string_lossy());
    assert_eq!(db::roots(&f.db).unwrap().len(), 1);
}
