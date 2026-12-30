//! A document may reference another indexed file under its own library root.
//! Resolve through the catalog, then check every component before returning an ID.
use crate::preview_cache::Source;
use crate::{AppState, Asset, TEXT_LIMIT, TextPreview, asset, checked_source, db, err, read_capped, storage, with_db};
use std::path::Path;
use tauri::State;

pub(crate) mod browser;
pub(crate) mod pictures;

fn contained(root: &Path, relative: &str) -> bool {
    let mut path = root.to_path_buf();
    for part in relative.split('/') {
        if part.is_empty() || part.contains([':', '\\']) || Path::new(part).file_name() != Some(part.as_ref()) {
            return false;
        }
        path.push(part);
        if !path.symlink_metadata().is_ok_and(|m| !storage::linked(&m)) {
            return false;
        }
    }
    path.is_file()
}

pub(crate) fn check(state: &AppState, a: &Asset) -> Result<(), String> {
    let root = with_db(state, |conn| db::root(conn, a.root_id))?;
    if root.missing || !contained(Path::new(&root.path), &a.rel_path) {
        return Err("changed".into());
    }
    checked_source(a.clone()).map(|_| ()).map_err(|_| "changed".into())
}

// Read HTML as text for the isolated viewer. Keep it out of ZIPs and automatic tagging.
fn can_read_text(kind: &str, ext: &str) -> bool {
    kind == "text" || matches!(ext, "svg" | "html" | "htm")
}

#[tauri::command(async)]
pub(crate) fn read_text(state: State<'_, AppState>, id: i64, source: Option<Source>) -> Result<TextPreview, String> {
    // The watcher can replace a file while its card is waiting in the render queue.
    let a = match &source {
        Some(expected) => expected.current(&state).map_err(|_| "changed")?,
        None => asset(&state, id)?,
    };
    if a.id != id || (source.is_none() && matches!(a.ext.as_str(), "html" | "htm")) {
        return Err("changed".into());
    }
    if !can_read_text(&a.kind, &a.ext) {
        return Err("type".into());
    }
    check(&state, &a)?;
    let preview = read_capped(Path::new(&a.path), TEXT_LIMIT)?;
    check(&state, &a)?;
    if let Some(expected) = source {
        expected.current(&state).map_err(|_| "changed")?;
    }
    Ok(preview)
}

#[test]
fn html_source_keeps_its_kind_and_read_limit() {
    for ext in ["html", "htm"] {
        let kind = crate::kind::kind_of(ext);
        assert_eq!(kind, "other");
        assert!(can_read_text(kind, ext));
    }
    assert!(!can_read_text("other", "mhtml"));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("artifact.HTML");
    let source = "<script>run()</script>";
    std::fs::write(&path, source.to_owned() + &" ".repeat(TEXT_LIMIT as usize)).unwrap();
    let preview = read_capped(&path, TEXT_LIMIT).unwrap();
    assert!(preview.truncated);
    assert_eq!(preview.text.len(), TEXT_LIMIT as usize);
    assert!(preview.text.starts_with(source));
}

const MAX_PDF: u64 = 32 * 1024 * 1024;

fn pdf_bytes(reader: impl std::io::Read, limit: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut data = Vec::new();
    reader.take(limit + 1).read_to_end(&mut data).map_err(err)?;
    if data.len() as u64 > limit {
        return Err("large".into());
    }
    if !data[..data.len().min(1024)].windows(5).any(|s| s == b"%PDF-") {
        return Err("invalid".into());
    }
    Ok(data)
}

#[tauri::command(async)]
pub(crate) fn read_pdf(state: State<'_, AppState>, id: i64) -> Result<tauri::ipc::Response, String> {
    let a = asset(&state, id)?;
    if a.ext != "pdf" {
        return Err("type".into());
    }
    if a.size as u64 > MAX_PDF {
        return Err("large".into());
    }
    check(&state, &a)?;
    let data = pdf_bytes(std::fs::File::open(&a.path).map_err(err)?, MAX_PDF)?;
    check(&state, &a)?;
    Ok(tauri::ipc::Response::new(data))
}

#[test]
fn pdf_read_needs_a_header_and_observes_cap_even_if_size_changes() {
    let bytes = b"%PDF-1.4";
    assert_eq!(pdf_bytes(&bytes[..], 8).unwrap(), bytes);
    assert_eq!(pdf_bytes(&bytes[..], 7).unwrap_err(), "large");
    assert_eq!(pdf_bytes(&b"not a pdf"[..], 100).unwrap_err(), "invalid");
}

#[tauri::command(async)]
pub(crate) fn document_reference(state: State<'_, AppState>, id: i64, relative: String) -> Result<Asset, String> {
    let a = asset(&state, id)?;
    if !matches!(a.ext.as_str(), "md" | "markdown") || relative.len() > 4096 {
        return Err("type".into());
    }
    check(&state, &a)?;
    let other = with_db(&state, |conn| {
        conn.query_row(
            "SELECT id FROM available_assets WHERE root_id = ?1 AND rel_path = ?2",
            rusqlite::params![a.root_id, relative],
            |row| row.get(0),
        )
    })?;
    let target = asset(&state, other).map_err(err)?;
    if target.root_id != a.root_id || target.rel_path != relative {
        return Err("changed".into());
    }
    check(&state, &target)?;
    Ok(target)
}

#[test]
fn references_reject_escape_and_links() {
    let tmp = tempfile::tempdir().unwrap();
    let path = tmp.path();
    std::fs::write(path.join("example.md"), b"hello").unwrap();
    assert!(contained(path, "example.md"));
    for invalid in [
        "..",
        "../example.md",
        "./example.md",
        "/example.md",
        "C:/example.md",
        "example.md:stream",
    ] {
        assert!(!contained(path, invalid));
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(path.join("example.md"), path.join("link")).unwrap();
        assert!(!contained(path, "link"));
    }
}
