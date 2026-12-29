use super::*;
use crate::archive::tests::fixture;
use rawzip::CompressionMethod;
use std::fs;

const STORE: CompressionMethod = CompressionMethod::STORE;
fn encoded(fmt: ImageFormat) -> Vec<u8> {
    let img = DynamicImage::new_rgb8(480, 240);
    let mut out = Cursor::new(vec![]);
    img.write_to(&mut out, fmt).unwrap();
    out.into_inner()
}

#[test]
fn attribute_only_empty_directories_are_browsable() {
    let dir = tempfile::tempdir().unwrap();
    for attributes in [0x10u32, 0o040000 << 16] {
        let mut data = fixture(&[("empty", b"", STORE)]);
        let at = data.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
        data[at + 38..at + 42].copy_from_slice(&attributes.to_le_bytes());
        fs::write(dir.path().join("pack.zip"), data).unwrap();
        let o = Opened::load(1, dir.path().into(), "pack.zip".into(), &AtomicBool::new(false)).unwrap();
        let mut loc = Location {
            asset_id: 1,
            revision: None,
            folder: String::new(),
            offset: 0,
            focus: None,
        };
        let root = page(&o.zip, &o.revision, &loc).unwrap();
        assert_eq!(root.entries[0].preview, "folder");
        loc.folder = format!("{}/", root.entries[0].name);
        assert_eq!(page(&o.zip, &o.revision, &loc).unwrap().total, 0);
    }
}

#[test]
fn folders_preserve_duplicate_ordinals_and_land_on_the_search_hit() {
    let dir = tempfile::tempdir().unwrap();
    let mut files = vec![("Art/coin.png", b"x".as_slice(), STORE); 60];
    files.extend([
        ("Art/sub/tree.jpg", b"x".as_slice(), STORE),
        ("music.ogg", b"x", STORE),
        ("nested.zip", b"x", STORE),
    ]);
    fs::write(dir.path().join("pack.zip"), fixture(&files)).unwrap();
    let o = Opened::load(1, dir.path().into(), "pack.zip".into(), &AtomicBool::new(false)).unwrap();
    let mut loc = Location {
        asset_id: 1,
        revision: None,
        folder: String::new(),
        offset: 0,
        focus: None,
    };
    let root = page(&o.zip, &o.revision, &loc).unwrap();
    assert_eq!((root.total, root.skipped), (2, 1));
    assert_eq!((root.entries[0].name.as_str(), root.entries[0].ordinal), ("Art", None));
    assert_eq!(root.entries[1].preview, "unsupported");
    loc.folder = "Art/".into();
    loc.focus = Some(58);
    let art = page(&o.zip, &o.revision, &loc).unwrap();
    assert_eq!((art.total, art.offset), (61, PAGE));
    assert_eq!(art.entries[11].ordinal, Some(58));
    loc.revision = Some("stale".into());
    assert!(matches!(page(&o.zip,&o.revision,&loc),Err(e) if e==CHANGED));
    loc.revision = None;
    loc.folder = "../".into();
    assert!(page(&o.zip, &o.revision, &loc).is_err());
}

#[test]
fn only_supported_images_decode_and_cache_outside_the_root() {
    let dir = tempfile::tempdir().unwrap();
    let cache = tempfile::tempdir().unwrap();
    let png = encoded(ImageFormat::Png);
    let jpeg = encoded(ImageFormat::Jpeg);
    let webp = encoded(ImageFormat::WebP);
    let bytes = fixture(&[
        ("1.png", &png, CompressionMethod::DEFLATE),
        ("2.JPG", &jpeg, STORE),
        ("3.webp", &webp, STORE),
        ("4.png", b"broken", STORE),
        ("5.svg", &png, STORE),
    ]);
    let path = dir.path().join("pack.zip");
    fs::write(&path, &bytes).unwrap();
    let stop = AtomicBool::new(false);
    let open = || Opened::load(1, dir.path().into(), "pack.zip".into(), &stop).unwrap();
    let o = open();
    let container = thumbs::cache_name("pack.zip", 42, 1);
    let key = |ordinal, edge| output(cache.path(), &container, &o.revision, ordinal, edge);
    for i in 0..3 {
        let out = key(i, 192);
        let img = render(&o, i, 192, &out, &stop).unwrap().unwrap();
        assert_eq!((img.width(), img.height()), (192, 96));
        thumbs::save(&img, &out).unwrap();
        assert!(render(&open(), i, 192, &out, &stop).unwrap().is_none());
        assert_ne!(out, key(i, 960));
    }
    assert_eq!(fs::read_dir(cache.path()).unwrap().count(), 3);
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(render(&o, 3, 192, &key(3, 192), &stop).unwrap_err(), INVALID);
    assert_eq!(render(&o, 4, 192, &key(4, 192), &stop).unwrap_err(), "unsupported");
    fs::write(key(0, 192), b"truncated").unwrap();
    assert!(render(&o, 0, 192, &key(0, 192), &stop).unwrap().is_some());
    let replacement = dir.path().join("new");
    fs::write(&replacement, &bytes).unwrap();
    fs::rename(replacement, path).unwrap();
    assert_eq!(render(&o, 1, 192, &key(1, 192), &stop).unwrap_err(), CHANGED);
}

#[test]
fn reject_large_header_before_raster_allocation() {
    let mut png = encoded(ImageFormat::Png);
    png[16..20].copy_from_slice(&4001u32.to_be_bytes());
    png[20..24].copy_from_slice(&4000u32.to_be_bytes());
    let crc = crc32fast::hash(&png[12..29]);
    png[29..33].copy_from_slice(&crc.to_be_bytes());
    assert_eq!(decode(&png, ImageFormat::Png, 192).unwrap_err(), LARGE);
}

#[test]
fn closing_a_view_cancels_all_visible_and_queued_requests() {
    let stop = Arc::<AtomicBool>::default();
    let requests: Vec<_> = (0..48).map(|_| Arc::<AtomicBool>::default()).collect();
    let session = Session {
        plan: None,
        token: "one".into(),
        opened: None,
        stop: stop.clone(),
        requests: requests
            .iter()
            .enumerate()
            .map(|(i, r)| (i.to_string(), r.clone()))
            .collect(),
    };
    drop(session);
    assert!(stop.load(Ordering::Relaxed));
    assert!(requests.iter().all(|r| r.load(Ordering::Relaxed)));
}
