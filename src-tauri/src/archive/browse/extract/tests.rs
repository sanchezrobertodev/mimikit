use super::*;
use crate::archive::tests::fixture;
use rawzip::CompressionMethod;
use tempfile::tempdir;

const STORE: CompressionMethod = CompressionMethod::STORE;

fn prepare(root: &Path, data: &[u8], ordinals: &[usize]) -> (Opened, Plan) {
    // On macOS the OS temporary directory can be reached through /var.
    #[cfg(unix)]
    let root = root.canonicalize().unwrap();
    #[cfg(unix)]
    let root = root.as_path();
    let stop = AtomicBool::new(false);
    fs::write(root.join("pack.zip"), data).unwrap();
    let source = Opened::load(1, root.into(), "pack.zip".into(), &stop).unwrap();
    let dest = root.join("Library");
    fs::create_dir_all(&dest).unwrap();
    let (preview, folders) = plan(&source.zip, ordinals, &dest, &stop).unwrap();
    let root = db::Root {
        id: 1,
        path: root.to_string_lossy().into(),
        missing: false,
    };
    (
        source,
        Plan {
            root,
            dest,
            preview,
            folders,
        },
    )
}

#[test]
fn opt_in_records_only_published_members_and_hashes_the_stream() {
    let tmp = tempdir().unwrap();
    let data = fixture(&[("coin", b"gold", STORE), ("coin", b"skipped", STORE)]);
    let (source, mut p) = prepare(tmp.path(), &data, &[0, 1]);
    let db = Mutex::new(db::open_memory());
    db.lock().unwrap().execute_batch("INSERT INTO roots VALUES(1,'base');
        INSERT INTO assets(id,root_id,rel_path,name,ext,kind,size,mtime) VALUES(1,1,'pack.zip','pack.zip','zip','other',10,1);").unwrap();
    let result = transfer(
        &source,
        &mut p,
        &AtomicBool::new(false),
        || true,
        Some(&db),
        |f, b| f.write_all(b),
    );
    assert_eq!(result.completed, [0]);
    let conn = db.lock().unwrap();
    let (count, digest): (i64, String) = conn
        .query_row(
            "SELECT count(*),digest FROM archive_members WHERE batch=?1",
            [result.batch.unwrap()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(count, 1);
    assert_eq!(digest, blake3::hash(b"gold").to_hex().as_str());
}

#[test]
fn preserves_source_and_existing_files_and_skips_aliases() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let dest = root.join("Library");
    fs::create_dir_all(dest.join("art")).unwrap();
    fs::write(dest.join("Keep.png"), b"before").unwrap();
    let data = fixture(&[
        ("art/coin.png", b"gold", STORE),
        ("license.txt", b"CC0", CompressionMethod::DEFLATE),
        ("keep.PNG", b"after", STORE),
        ("art/coin.png", b"dup", STORE),
        ("ART/file", b"alias", STORE),
        ("art", b"wrong", STORE),
        ("nul.txt", b"bad", STORE),
        ("x. ", b"bad", STORE),
        ("nested/café", b"", STORE),
        ("nested/cafe\u{301}", b"x", STORE),
    ]);
    let (o, mut p) = prepare(root, &data, &(0..10).collect::<Vec<_>>());
    assert_eq!(p.preview.total, 7);
    assert_eq!(p.preview.rows[6].skip, Some("unsafe"));
    assert!(p.preview.rows[2..6].iter().all(|r| r.skip == Some("conflict")));
    let result = execute(&o, &mut p, &AtomicBool::new(false), || true);
    assert_eq!(result.error, None);
    assert_eq!(result.completed, [0, 1, 8]);
    assert_eq!(fs::read(dest.join("art/coin.png")).unwrap(), b"gold");
    assert_eq!(fs::read(dest.join("license.txt")).unwrap(), b"CC0");
    assert_eq!(fs::read(dest.join("Keep.png")).unwrap(), b"before");
    assert_eq!(fs::read(root.join("pack.zip")).unwrap(), data);
    assert_eq!(fs::read_dir(dest).unwrap().count(), 4);
}

#[test]
fn refuses_unsafe_paths_and_outside_destinations() {
    for part in [
        "",
        ".",
        "..",
        "/abs",
        "C:foo",
        "\\\\host",
        "file:stream",
        "COM¹.txt",
        "con .ext",
        "AUX",
        "bad?",
    ] {
        assert!(!valid(part), "{part}");
    }
    let a = tempdir().unwrap();
    let b = tempdir().unwrap();
    let (o, p) = prepare(a.path(), &fixture(&[("a", b"x", STORE)]), &[0]);
    assert!(destination(vec![p.root.clone()], b.path()).is_err());
    assert!(destination(vec![p.root], &p.dest).is_ok());
    assert!(plan(&o.zip, &[90], &p.dest, &AtomicBool::new(false)).is_err());
    assert_eq!(ready(&p.preview, 0), Err(SPACE));
    let mut big = p.preview;
    big.total = MAX_TOTAL + 1;
    assert_eq!(ready(&big, u64::MAX), Err(LIMIT));
}

#[test]
fn cancellation_after_one_success_keeps_only_the_completed_file() {
    let d = tempdir().unwrap();
    let data = fixture(&[("one", b"a", STORE), ("two", b"b", STORE)]);
    let (o, mut p) = prepare(d.path(), &data, &[0, 1]);
    let stop = AtomicBool::new(false);
    let mut checks = 0;
    let result = execute(&o, &mut p, &stop, || {
        checks += 1;
        if checks == 4 {
            stop.store(true, Ordering::Relaxed);
        }
        true
    });
    assert_eq!(result.completed, [0]);
    assert_eq!(result.error, Some(CANCELLED));
    assert_eq!(fs::read_dir(p.dest).unwrap().count(), 1);
}

#[test]
fn disk_full_during_write_discards_only_the_partial_file() {
    let d = tempdir().unwrap();
    let data = fixture(&[("song.wav", &[1; 65536], STORE)]);
    let (o, mut p) = prepare(d.path(), &data, &[0]);
    let other = p.dest.join(".mimikit-unrelated");
    fs::write(&other, b"keep").unwrap();
    let result = transfer(
        &o,
        &mut p,
        &AtomicBool::new(false),
        || true,
        None,
        |file, chunk| {
            file.write_all(&chunk[..10])?;
            Err(io::ErrorKind::StorageFull.into())
        },
    );
    assert_eq!(result.error, Some(SPACE));
    assert!(result.completed.is_empty());
    assert_eq!(fs::read_dir(p.dest).unwrap().count(), 1);
    assert_eq!(fs::read(other).unwrap(), b"keep");
}

#[test]
fn corrupt_stream_and_late_target_leave_no_partial_file() {
    let d = tempdir().unwrap();
    let mut data = fixture(&[("bad", b"content", STORE)]);
    data[33] ^= 1;
    let (o, mut p) = prepare(d.path(), &data, &[0]);
    let stop = AtomicBool::new(false);
    assert_eq!(execute(&o, &mut p, &stop, || true).error, Some(FAILED));
    assert_eq!(fs::read_dir(&p.dest).unwrap().count(), 0);
    let target = p.dest.join("late");
    let (o, mut p) = prepare(d.path(), &fixture(&[("late", b"new", STORE)]), &[0]);
    let mut n = 0;
    let result = execute(&o, &mut p, &stop, || {
        n += 1;
        if n == 2 {
            fs::write(&target, b"other").unwrap();
        }
        true
    });
    assert_eq!(result.error, Some(FAILED));
    assert_eq!(fs::read(target).unwrap(), b"other");
    assert_eq!(fs::read_dir(&p.dest).unwrap().count(), 1);
}

#[test]
fn folder_replacement_invalidates_plan_and_never_redirects_writes() {
    let d = tempdir().unwrap();
    let outside = tempdir().unwrap();
    let dir = d.path().join("Library/art");
    fs::create_dir_all(&dir).unwrap();
    let (o, mut p) = prepare(d.path(), &fixture(&[("art/a", b"x", STORE)]), &[0]);
    fs::rename(&dir, d.path().join("old")).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), &dir).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(outside.path(), &dir).is_err() {
        // Windows standard users without Developer Mode can still replace a directory.
        fs::create_dir(&dir).unwrap();
    }
    let stop = AtomicBool::new(false);
    assert!(execute(&o, &mut p, &stop, || true).completed.is_empty());
    assert!(!dir.join("a").exists());
    assert_eq!(fs::read_dir(outside.path()).unwrap().count(), 0);
    let (new, folders) = plan(&o.zip, &[0], &p.dest, &stop).unwrap();
    assert!(new.rows != p.preview.rows || folders != p.folders);
}

#[test]
fn replaced_archive_aborts_before_publication() {
    let d = tempdir().unwrap();
    let data = fixture(&[("one", b"x", STORE)]);
    let (o, mut p) = prepare(d.path(), &data, &[0]);
    let stop = AtomicBool::new(false);
    let mut n = 0;
    let result = execute(&o, &mut p, &stop, || {
        n += 1;
        if n == 2 {
            fs::write(d.path().join("new"), &data).unwrap();
            fs::rename(d.path().join("new"), d.path().join("pack.zip")).unwrap();
        }
        o.verify(&stop).is_ok()
    });
    assert_eq!(result.error, Some(CHANGED));
    assert_eq!(fs::read_dir(p.dest).unwrap().count(), 0);
}
