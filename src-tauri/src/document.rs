//! A document may reference another indexed file under its own library root.
//! Resolve through the catalog, then check every component before returning an ID.
use crate::{AppState, Asset, TEXT_LIMIT, TextPreview, asset, checked_source, db, err, read_capped, storage, with_db};
use std::path::Path;
use tauri::State;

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

#[tauri::command(async)]
pub(crate) fn read_text(state: State<'_, AppState>, id: i64) -> Result<TextPreview, String> {
    let a = asset(&state, id)?;
    if a.kind != "text" && a.ext != "svg" {
        return Err("type".into());
    }
    check(&state, &a)?;
    let preview = read_capped(Path::new(&a.path), TEXT_LIMIT)?;
    check(&state, &a)?;
    Ok(preview)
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
