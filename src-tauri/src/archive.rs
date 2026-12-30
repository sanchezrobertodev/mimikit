//! Read-only, synchronous ZIP access for a library worker. Ordinals belong to
//! this open archive only. Member names are display data, never OS paths.
use crate::db;
use flate2::{Decompress, FlushDecompress, Status};
use rawzip::{CompressionMethod, FileReader, ZipArchive, ZipArchiveEntryWayfinder, ZipFileHeaderRecord};
use rusqlite::Connection;
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read};
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub(crate) mod browse;
pub(crate) mod compare;
pub(crate) mod index;
pub(crate) mod jobs;

const MIB: u64 = 1024 * 1024;
const MAX_ENTRIES: usize = 100_000;
const MAX_DIRECTORY: u64 = 32 * MIB;
const MAX_MEMBER: u64 = 512 * MIB;
const MAX_TOTAL: u64 = 2048 * MIB;
const MAX_RATIO: u64 = 200;
const TIMEOUT: Duration = Duration::from_secs(30);
// Name, extra field and comment each fit a u16. Never allocate from a ZIP length.
const HEADER_BUFFER: usize = 3 * 65_535 + 46;
const CHUNK: usize = 32 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Directory,
    InvalidName,
    LinkOrSpecial,
    Encrypted,
    UnsupportedMethod,
    NestedArchive,
    TooLarge,
    HighRatio,
}

pub struct Member {
    pub name: Box<str>,
    pub kind: Kind,
    pub size: u64,
    compressed: u64,
    method: CompressionMethod,
    flags: u16,
    crc: u32,
    location: ZipArchiveEntryWayfinder,
}

fn classify(header: &ZipFileHeaderRecord<'_>, name: &str) -> Kind {
    let path = name.strip_suffix('/').unwrap_or(name);
    if path.split('/').any(|s| matches!(s, "" | "." | ".."))
        || path.contains(['\\', ':'])
        || path.chars().any(char::is_control)
    {
        return Kind::InvalidName;
    }
    let flags = header.flags();
    if flags.is_encrypted() || flags.has_strong_encryption() || flags.is_masked() {
        return Kind::Encrypted;
    }
    let attributes = header.external_attributes();
    // Reject Unix special files and Windows reparse points regardless of creator OS.
    let file_type = (attributes >> 16) & 0o170000;
    if !matches!(file_type, 0 | 0o040000 | 0o100000) || attributes & 0x400 != 0 {
        return Kind::LinkOrSpecial;
    }
    if header.is_dir() || file_type == 0o040000 || attributes & 0x10 != 0 {
        return Kind::Directory;
    }
    if !matches!(
        header.compression_method(),
        CompressionMethod::STORE | CompressionMethod::DEFLATE
    ) {
        return Kind::UnsupportedMethod;
    }
    if name
        .rsplit_once('.')
        .is_some_and(|(_, ext)| ["zip", "7z", "rar"].iter().any(|x| ext.eq_ignore_ascii_case(x)))
    {
        return Kind::NestedArchive;
    }
    let size = header.uncompressed_size_hint();
    let compressed = header.compressed_size_hint();
    if size > MAX_MEMBER || compressed > MAX_MEMBER + MIB {
        return Kind::TooLarge;
    }
    if size > compressed * MAX_RATIO {
        return Kind::HighRatio;
    }
    Kind::File
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn malformed(_: rawzip::Error) -> io::Error {
    invalid("Invalid or truncated ZIP")
}

fn check(cancel: &AtomicBool, start: Instant) -> io::Result<()> {
    if cancel.load(Ordering::Relaxed) {
        return Err(io::ErrorKind::Interrupted.into());
    }
    if start.elapsed() >= TIMEOUT {
        return Err(io::ErrorKind::TimedOut.into());
    }
    Ok(())
}

pub struct Archive {
    zip: ZipArchive<FileReader>,
    members: Vec<Member>,
}

impl Archive {
    /// Only hold the library lock for the lookup. Opening and listing can block.
    pub fn open(db: &Mutex<Connection>, id: i64, cancel: &AtomicBool) -> io::Result<Self> {
        check(cancel, Instant::now())?;
        let (asset, root) = {
            let conn = db.lock().unwrap();
            let asset = db::asset(&conn, id).map_err(io::Error::other)?;
            let root = db::root(&conn, asset.root_id).map_err(io::Error::other)?;
            (asset, root)
        };
        let source = Self::source(Path::new(&root.path), &asset.rel_path)?;
        Self::list(source, cancel)
    }

    fn source(root: &Path, rel: &str) -> io::Result<File> {
        let path = root.join(rel);
        if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
            || !rel
                .split('/')
                .all(|s| !matches!(s, "" | "." | "..") && !s.contains(['\\', ':']))
            || !path.symlink_metadata()?.is_file()
        {
            return Err(invalid("Expected a ZIP file inside the library"));
        }
        let source = path.canonicalize()?;
        if !source.starts_with(root.canonicalize()?) {
            return Err(invalid("ZIP outside the library"));
        }
        File::open(source)
    }

    fn list(file: File, cancel: &AtomicBool) -> io::Result<Self> {
        let start = Instant::now();
        check(cancel, start)?;
        let mut buffer = vec![0; HEADER_BUFFER];
        let zip = ZipArchive::from_file(file, &mut buffer).map_err(malformed)?;
        let span = zip
            .eocd_offset()
            .checked_sub(zip.directory_offset())
            .ok_or_else(|| invalid("Invalid ZIP directory"))?;
        if span > MAX_DIRECTORY || zip.entries_hint() > MAX_ENTRIES as u64 {
            return Err(invalid("ZIP directory exceeds limits"));
        }
        // The count is untrusted. Bound actual records and name bytes too. Even
        // with Vec growth, 100k fixed records plus 32 MiB of names fit in 128 MiB.
        let mut entries = zip.entries(&mut buffer);
        let mut members = Vec::new();
        let mut name_bytes = 0;
        while let Some(header) = entries.next_entry().map_err(malformed)? {
            check(cancel, start)?;
            let bytes = header.file_path().as_bytes();
            name_bytes += bytes.len();
            if members.len() >= MAX_ENTRIES || name_bytes > MAX_DIRECTORY as usize {
                return Err(invalid("ZIP directory exceeds limits"));
            }
            // Never silently merge undecodable names through lossy conversion.
            let name = std::str::from_utf8(bytes).unwrap_or_default();
            members.push(Member {
                name: name.into(),
                kind: classify(&header, name),
                size: header.uncompressed_size_hint(),
                compressed: header.compressed_size_hint(),
                method: header.compression_method(),
                flags: header.flags().bits(),
                crc: header.crc32(),
                location: header.wayfinder(),
            });
        }
        if members.len() as u64 != zip.entries_hint() {
            return Err(invalid("Incorrect ZIP member count"));
        }
        check(cancel, start)?;
        Ok(Self { zip, members })
    }

    /// Directory order preserves distinct entries with identical names.
    pub fn members(&self) -> &[Member] {
        &self.members
    }

    // Shared by the index, search deep links and the browser. This describes
    // a directory revision, not a verified hash of every member's contents.
    fn revision(&self, identity: Option<&str>) -> String {
        let mut digest = blake3::Hasher::new();
        digest.update(identity.unwrap_or_default().as_bytes());
        for member in self.members() {
            digest.update(&(member.name.len() as u64).to_le_bytes());
            digest.update(member.name.as_bytes());
            digest.update(&member.crc.to_le_bytes());
            digest.update(&member.size.to_le_bytes());
        }
        digest.finalize().to_string()
    }

    /// Chunks are provisional until this returns success. Discard output on
    /// any error, including an integrity failure after the final chunk.
    pub fn read_members(
        &self,
        ordinals: &[usize],
        cancel: &AtomicBool,
        mut consume: impl FnMut(usize, &[u8]) -> io::Result<()>,
    ) -> io::Result<()> {
        if ordinals.len() > MAX_ENTRIES {
            return Err(invalid("Too many ZIP members selected"));
        }
        let mut remaining = MAX_TOTAL;
        for &index in ordinals {
            let member = self
                .members
                .get(index)
                .filter(|m| m.kind == Kind::File)
                .ok_or_else(|| invalid("Unavailable ZIP member"))?;
            remaining = remaining
                .checked_sub(member.size)
                .ok_or_else(|| invalid("ZIP selection exceeds limit"))?;
        }
        let mut buffer = vec![0; HEADER_BUFFER];
        for &index in ordinals {
            let start = Instant::now();
            check(cancel, start)?;
            let member = &self.members[index];
            let entry = self.zip.get_entry(member.location).map_err(malformed)?;
            let local = entry.local_header(&mut buffer).map_err(malformed)?;
            if local.file_path().as_bytes() != member.name.as_bytes()
                || local.compression_method() != member.method
                || local.flags().bits() != member.flags
                || (!local.flags().has_data_descriptor()
                    && (local.crc32() != member.crc
                        || local.compressed_size_hint() != member.compressed
                        || local.uncompressed_size_hint() != member.size))
                || entry.compressed_data_range().1 > self.zip.directory_offset()
            {
                return Err(invalid("Inconsistent ZIP headers"));
            }
            member.stream(entry.reader(), cancel, start, |chunk| consume(index, chunk))?;
        }
        Ok(())
    }
}

impl Member {
    fn stream(
        &self,
        reader: impl Read,
        cancel: &AtomicBool,
        start: Instant,
        mut consume: impl FnMut(&[u8]) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut input = BufReader::with_capacity(CHUNK, reader);
        let mut output = vec![0; CHUNK];
        let mut decoder = (self.method == CompressionMethod::DEFLATE).then(|| Decompress::new(false));
        let mut crc = crc32fast::Hasher::new();
        let (mut packed, mut expanded) = (0u64, 0u64);
        loop {
            check(cancel, start)?;
            let bytes = input.fill_buf()?;
            // Drive Deflate one bounded input/output chunk at a time. Require
            // an actual end marker, even if an early EOF would match the CRC.
            let (used, chunk, done) = if let Some(decoder) = &mut decoder {
                let status = decoder
                    .decompress(bytes, &mut output, FlushDecompress::None)
                    .map_err(|_| invalid("Invalid Deflate stream"))?;
                let written = (decoder.total_out() - expanded) as usize;
                (
                    (decoder.total_in() - packed) as usize,
                    &output[..written],
                    status == Status::StreamEnd,
                )
            } else {
                (bytes.len(), bytes, bytes.is_empty())
            };
            if !done && used == 0 && chunk.is_empty() {
                return Err(invalid("Truncated Deflate stream"));
            }
            expanded += chunk.len() as u64;
            packed += used as u64;
            if expanded > self.size {
                return Err(invalid("ZIP member exceeds declared size"));
            }
            if !chunk.is_empty() {
                crc.update(chunk);
                consume(chunk)?;
            }
            input.consume(used);
            if done {
                break;
            }
        }
        check(cancel, start)?;
        if expanded != self.size || packed != self.compressed || crc.finalize() != self.crc {
            return Err(invalid("ZIP size or checksum mismatch"));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
