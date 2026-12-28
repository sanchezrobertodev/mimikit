use super::*;
use flate2::{Compression, write::DeflateEncoder};
use rawzip::ZipArchiveWriter;
use std::io::{Seek, Write};

pub(super) fn fixture(files: &[(&str, &[u8], CompressionMethod)]) -> Vec<u8> {
    let mut zip = ZipArchiveWriter::new(Vec::new());
    for &(name, bytes, method) in files {
        let (mut entry, config) = zip.new_file(name).compression_method(method).start().unwrap();
        let descriptor = if method == CompressionMethod::DEFLATE {
            let mut writer = config.wrap(DeflateEncoder::new(&mut entry, Compression::default()));
            writer.write_all(bytes).unwrap();
            let (encoder, desc) = writer.finish().unwrap();
            encoder.finish().unwrap();
            desc
        } else {
            let mut writer = config.wrap(&mut entry);
            writer.write_all(bytes).unwrap();
            writer.finish().unwrap().1
        };
        entry.finish(descriptor).unwrap();
    }
    zip.finish().unwrap()
}

fn list(bytes: &[u8]) -> io::Result<Archive> {
    let mut file = tempfile::tempfile()?;
    file.write_all(bytes)?;
    file.rewind()?;
    Archive::list(file, &AtomicBool::new(false))
}

fn read(zip: &Archive, index: usize) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    zip.read_members(&[index], &AtomicBool::new(false), |_, chunk| {
        bytes.extend_from_slice(chunk);
        Ok(())
    })?;
    Ok(bytes)
}

// Mutate directory records without relying on a writer to emit invalid ZIPs.
fn central(data: &mut [u8]) -> &mut [u8] {
    let at = data.windows(4).position(|w| w == b"PK\x01\x02").unwrap();
    &mut data[at..]
}

const STORE: CompressionMethod = CompressionMethod::STORE;
const DEFLATE: CompressionMethod = CompressionMethod::DEFLATE;

#[test]
fn library_lookup_keeps_duplicate_names_in_order_and_leaves_no_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("pack.ZIP");
    let bytes = fixture(&[
        ("日本/coin.png", b"first", STORE),
        ("日本/coin.png", b"second", DEFLATE),
        ("empty", b"", DEFLATE),
    ]);
    std::fs::write(&path, &bytes).unwrap();
    let conn = db::open_memory();
    conn.execute("INSERT INTO roots (path) VALUES (?1)", [dir.path().to_str().unwrap()])
        .unwrap();
    conn.execute(
        "INSERT INTO assets (root_id, rel_path, name, ext, kind, size, mtime)
        VALUES (1, 'pack.ZIP', 'pack.ZIP', 'zip', 'other', ?1, 0)",
        [bytes.len() as i64],
    )
    .unwrap();
    let db = Mutex::new(conn);
    let cancel = AtomicBool::new(false);
    assert!(Archive::open(&db, 2, &cancel).is_err());
    let zip = Archive::open(&db, 1, &cancel).unwrap();
    assert_eq!(zip.members().len(), 3);
    assert_eq!(&*zip.members()[0].name, "日本/coin.png");
    assert_eq!(zip.members()[0].name, zip.members()[1].name);
    assert_eq!(read(&zip, 1).unwrap(), b"second");
    assert_eq!(read(&zip, 0).unwrap(), b"first");
    assert!(read(&zip, 2).unwrap().is_empty());
    assert!(read(&zip, 3).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn empty_corrupt_and_truncated_directories() {
    assert!(list(&fixture(&[])).unwrap().members().is_empty());
    assert!(list(b"not a zip").is_err());
    let mut data = fixture(&[("a", b"data", STORE)]);
    assert!(list(&data[..data.len() - 1]).is_err());
    let len = data.len();
    data[len - 12..len - 10].copy_from_slice(&2u16.to_le_bytes());
    assert!(list(&data).is_err());
}

#[test]
fn skip_reasons_do_not_hide_other_members() {
    let mut data = fixture(&[
        ("a", b"", STORE),
        ("b", b"", STORE),
        ("c", b"", STORE),
        ("d", b"", STORE),
        ("e", b"", STORE),
        ("file.ZIP", b"", STORE),
        ("ok", b"ok", STORE),
    ]);
    let offsets: Vec<_> = data
        .windows(4)
        .enumerate()
        .filter_map(|(i, w)| (w == b"PK\x01\x02").then_some(i))
        .collect();
    data[offsets[0] + 8] |= 1;
    data[offsets[1] + 38..offsets[1] + 42].copy_from_slice(&(0o120777u32 << 16).to_le_bytes());
    data[offsets[2] + 10] = 99;
    data[offsets[3] + 46] = 0xff;
    data[offsets[4] + 46] = b'.';
    let zip = list(&data).unwrap();
    for (index, expected) in [
        Kind::Encrypted,
        Kind::LinkOrSpecial,
        Kind::UnsupportedMethod,
        Kind::InvalidName,
        Kind::InvalidName,
        Kind::NestedArchive,
    ]
    .into_iter()
    .enumerate()
    {
        assert_eq!(zip.members()[index].kind, expected);
        assert!(read(&zip, index).is_err());
    }
    assert_eq!(read(&zip, 6).unwrap(), b"ok");
}

#[test]
fn oversized_high_ratio_and_excessive_selection_are_rejected_before_output() {
    let mut data = fixture(&[("large", b"x", STORE), ("ratio", &vec![0; CHUNK], DEFLATE)]);
    central(&mut data)[24..28].copy_from_slice(&(MAX_MEMBER as u32 + 1).to_le_bytes());
    let mut zip = list(&data).unwrap();
    assert_eq!(zip.members()[0].kind, Kind::TooLarge);
    assert_eq!(zip.members()[1].kind, Kind::HighRatio);
    zip.members[0].kind = Kind::File;
    zip.members[0].size = MAX_MEMBER;
    let result = zip.read_members(&[0; 5], &AtomicBool::new(false), |_, _| {
        panic!("must preflight selection")
    });
    assert!(result.unwrap_err().to_string().contains("selection"));
}

#[test]
fn mismatched_headers_lengths_and_crc_fail_without_releasing_excess_bytes() {
    for method in [STORE, DEFLATE] {
        let data = fixture(&[("a", b"contents", method)]);
        let mut corrupt = data.clone();
        corrupt[30] = b'b';
        assert!(read(&list(&corrupt).unwrap(), 0).is_err());
        let mut corrupt = data.clone();
        central(&mut corrupt)[16] ^= 1;
        assert!(read(&list(&corrupt).unwrap(), 0).is_err());
        let mut corrupt = data.clone();
        central(&mut corrupt)[24] = 4;
        let zip = list(&corrupt).unwrap();
        assert!(
            zip.read_members(&[0], &AtomicBool::new(false), |_, _| panic!("oversized chunk"))
                .is_err()
        );
        let mut corrupt = data;
        central(&mut corrupt)[20] -= 1;
        assert!(read(&list(&corrupt).unwrap(), 0).is_err());
    }
}

#[test]
fn cancellation_deadline_and_sink_errors_stop_streaming() {
    let cancel = AtomicBool::new(true);
    assert!(
        matches!(Archive::list(tempfile::tempfile().unwrap(), &cancel), Err(e) if e.kind() == io::ErrorKind::Interrupted)
    );
    cancel.store(false, Ordering::Relaxed);
    assert_eq!(
        check(&cancel, Instant::now() - TIMEOUT).unwrap_err().kind(),
        io::ErrorKind::TimedOut
    );
    let bytes: Vec<_> = (0..4 * CHUNK).map(|i| ((i * 17) % 251) as u8).collect();
    for method in [STORE, DEFLATE] {
        let zip = list(&fixture(&[("sprite", &bytes, method)])).unwrap();
        assert_eq!(read(&zip, 0).unwrap(), bytes);
        let mut calls = 0;
        let result = zip.read_members(&[0], &cancel, |_, chunk| {
            assert!(chunk.len() <= CHUNK);
            calls += 1;
            cancel.store(true, Ordering::Relaxed);
            Ok(())
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::Interrupted);
        assert_eq!(calls, 1);
        cancel.store(false, Ordering::Relaxed);
        let err = zip
            .read_members(&[0], &cancel, |_, _| Err(io::ErrorKind::WriteZero.into()))
            .unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::WriteZero);
    }
}

#[test]
fn zip64_at_entry_limit_and_over() {
    fn directories(count: usize) -> Vec<u8> {
        let mut zip = ZipArchiveWriter::new(Vec::new());
        for _ in 0..count {
            zip.new_dir("folder/").create().unwrap();
        }
        zip.finish().unwrap()
    }
    let archive = list(&directories(MAX_ENTRIES)).unwrap();
    assert_eq!(archive.members().len(), MAX_ENTRIES);
    assert!(archive.members().iter().all(|m| m.kind == Kind::Directory));
    let mut data = directories(MAX_ENTRIES + 1);
    assert!(list(&data).is_err());
    // Even if both ZIP64 counts understate the number of records.
    let offset = data.windows(4).rposition(|w| w == b"PK\x06\x06").unwrap();
    for field in [offset + 24, offset + 32] {
        data[field..field + 8].copy_from_slice(&(MAX_ENTRIES as u64).to_le_bytes());
    }
    assert!(list(&data).is_err());
}
