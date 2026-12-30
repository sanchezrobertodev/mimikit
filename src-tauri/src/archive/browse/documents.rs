//! Only a selected, validated member can be read. References resolve by an
//! unambiguous virtual name, never by passing an archive path to the OS.
use super::*;
use std::time::{Duration, Instant};

pub(super) fn text(member: &Member) -> bool {
    member
        .name
        .rsplit_once('.')
        .is_some_and(|(_, ext)| kind::kind_of(&ext.to_ascii_lowercase()) == "text")
}

pub(super) fn fits(member: &Member) -> bool {
    member.size <= crate::TEXT_LIMIT && member.compressed <= 2 * crate::TEXT_LIMIT
}

#[derive(Serialize, Debug)]
pub(crate) struct Document {
    path: String,
    ordinal: usize,
    text: Option<String>,
}

fn read(
    opened: &Opened,
    revision: &str,
    ordinal: usize,
    relative: Option<&str>,
    stop: &AtomicBool,
) -> Result<Document, String> {
    if opened.revision != revision {
        return Err(CHANGED.into());
    }
    let fresh = opened.verify(stop)?;
    let zip = fresh.as_ref().unwrap_or(&opened.zip);
    let selected = zip
        .members()
        .get(ordinal)
        .filter(|m| m.kind == Kind::File && text(m) && !kind::ignored_rel(&m.name, || false))
        .ok_or(INVALID)?;
    if !fits(selected) {
        return Err(LARGE.into());
    }
    let start = Instant::now();
    if let Some(relative) = relative {
        if relative.len() > 4096 || kind::ignored_rel(relative, || false) {
            return Err(INVALID.into());
        }
        let mut found = None;
        for (index, member) in zip.members().iter().enumerate() {
            if index % 128 == 0 && stop.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            if member.name.as_ref() != relative {
                continue;
            }
            if found.is_some() || member.kind != Kind::File {
                return Err(INVALID.into());
            }
            found = Some(index);
        }
        return Ok(Document {
            path: relative.into(),
            ordinal: found.ok_or(INVALID)?,
            text: None,
        });
    }
    let mut bytes = Vec::with_capacity(selected.size as usize);
    zip.read_members(&[ordinal], stop, |_, chunk| {
        if start.elapsed() > Duration::from_secs(3) || bytes.len() + chunk.len() > crate::TEXT_LIMIT as usize {
            return Err(std::io::ErrorKind::TimedOut.into());
        }
        bytes.extend_from_slice(chunk);
        Ok(())
    })
    .map_err(|_| {
        if stop.load(Ordering::Relaxed) {
            CANCELLED
        } else {
            INVALID
        }
    })?;
    if stop.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    let text = String::from_utf8(bytes).map_err(|_| INVALID)?;
    if text.contains('\0') {
        return Err(INVALID.into());
    }
    Ok(Document {
        path: selected.name.to_string(),
        ordinal,
        text: Some(text),
    })
}

#[tauri::command]
pub(crate) async fn archive_document(
    app: AppHandle,
    session: String,
    request: String,
    revision: String,
    ordinal: usize,
    relative: Option<String>,
) -> Result<Document, String> {
    let state = app.state::<AppState>();
    let stop = Arc::<AtomicBool>::default();
    state.archive_view.with(&session, |s| {
        if s.requests.len() >= 64 || s.requests.contains_key(&request) {
            return Err(CANCELLED.into());
        }
        s.requests.insert(request.clone(), stop.clone());
        Ok(())
    })?;
    let permit = DECODER.acquire().await.map_err(err)?;
    let opened = state.archive_view.with(&session, |s| {
        if stop.load(Ordering::Relaxed) || s.opened.is_none() {
            s.requests.remove(&request);
            return Err(CANCELLED.into());
        }
        Ok(s.opened.clone().unwrap())
    })?;
    let handle = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let document = read(&opened, &revision, ordinal, relative.as_deref(), &stop)?;
        opened.current(&handle.state::<AppState>(), &stop)?;
        Ok(document)
    })
    .await
    .map_err(err);
    drop(permit);
    state.archive_view.with(&session, |s| {
        s.requests.remove(&request);
        Ok(())
    })?;
    result?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::archive::tests::fixture;
    use std::fs;

    #[test]
    fn documents_keep_ordinals_reject_ambiguous_links_and_never_extract() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let path = root.join("files.zip");
        let store = rawzip::CompressionMethod::STORE;
        let mut original = fixture(&[
            ("README.md", b"first", store),
            ("README.md", b"second", store),
            ("data/test.csv", b"a,b", store),
            ("ok/bad.md", b"hidden", store),
            ("large.txt", &vec![b'x'; crate::TEXT_LIMIT as usize + 1], store),
            ("binary.md", b"not\0text", store),
            ("tile.png", b"img", store),
            ("artifact.HTML", b"<p>hello</p>", store),
            ("index.htm", b"<p>hello</p>", store),
        ]);
        // The fixture writer normalizes traversal. Change both records on disk.
        while let Some(i) = original.windows(9).position(|w| w == b"ok/bad.md") {
            original[i..i + 2].copy_from_slice(b"..");
        }
        fs::write(&path, &original).unwrap();
        let stop = AtomicBool::new(false);
        let o = Opened::load(1, root.into(), "files.zip".into(), &stop).unwrap();
        let read_member = |i, path| read(&o, &o.revision, i, path, &stop);
        assert_eq!(read_member(0, None).unwrap().text.as_deref(), Some("first"));
        assert_eq!(read_member(1, None).unwrap().text.as_deref(), Some("second"));
        assert_eq!(read_member(0, Some("data/test.csv")).unwrap().ordinal, 2);
        assert!(read_member(2, Some("README.md")).is_err());
        assert!(read_member(0, Some("../bad.md")).is_err());
        assert!(read_member(3, None).is_err());
        assert_eq!(read_member(4, None).unwrap_err(), LARGE);
        assert!(read_member(5, None).is_err());
        assert!(read_member(6, None).is_err());
        assert_eq!(read_member(7, None).unwrap_err(), INVALID);
        assert_eq!(read_member(8, None).unwrap_err(), INVALID);
        assert_eq!(read_member(0, Some("tile.png")).unwrap().ordinal, 6);
        assert_eq!(read(&o, "stale", 0, None, &stop).unwrap_err(), CHANGED);
        stop.store(true, Ordering::Relaxed);
        assert_eq!(read_member(0, None).unwrap_err(), CANCELLED);
        assert_eq!(fs::read(&path).unwrap(), original);
        assert_eq!(fs::read_dir(root).unwrap().count(), 1);
        stop.store(false, Ordering::Relaxed);
        fs::rename(&path, root.join("original.zip")).unwrap();
        fs::write(&path, fixture(&[("README.md", b"replacement", store)])).unwrap();
        assert_eq!(read_member(0, None).unwrap_err(), CHANGED);
    }
}
