//! External viewers stay on this device, outside library backups. Only the
//! native picker can register an application. IPC never accepts a command line.
use crate::{AppState, asset, checked_source, err};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    process::Command,
    sync::Mutex,
};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::DialogExt;

static PREFERENCES: Mutex<()> = Mutex::new(());
type Apps = BTreeMap<String, PathBuf>;

pub(crate) fn can_open_default(ext: &str) -> bool {
    // A readable source file can be an executable association on Windows.
    (ext == "pdf" || crate::kind::kind_of(ext) != "other")
        && !matches!(
            ext,
            "py" | "pyw"
                | "js"
                | "mjs"
                | "cjs"
                | "jsx"
                | "ts"
                | "tsx"
                | "cs"
                | "lua"
                | "gd"
                | "rs"
                | "java"
                | "c"
                | "cpp"
                | "h"
                | "hpp"
        )
}

fn app_path(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    #[cfg(target_os = "macos")]
    {
        path.is_dir() && path.extension().is_some_and(|s| s.eq_ignore_ascii_case("app"))
    }
    #[cfg(windows)]
    {
        path.is_file() && path.extension().is_some_and(|s| s.eq_ignore_ascii_case("exe"))
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
}

fn preference(data: &Path, ext: &str, change: Option<Option<PathBuf>>) -> Result<Option<PathBuf>, String> {
    let _lock = PREFERENCES.lock().map_err(err)?;
    let path = data.join("external-viewers.json");
    let mut apps: Apps = match fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(err)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Apps::new(),
        Err(e) => return Err(err(e)),
    };
    if let Some(next) = change {
        if let Some(app) = next {
            apps.insert(ext.into(), app);
        } else {
            apps.remove(ext);
        }
        let tmp = tempfile::NamedTempFile::new_in(data).map_err(err)?;
        serde_json::to_writer(tmp.as_file(), &apps).map_err(err)?;
        tmp.as_file().sync_all().map_err(err)?;
        tmp.persist(path).map_err(err)?;
    }
    Ok(apps.remove(ext))
}

fn is_blender(path: &Path) -> bool {
    path.file_stem().is_some_and(|s| s.eq_ignore_ascii_case("blender")) && app_path(path)
}

pub(crate) fn blender_path(data: &Path) -> Result<PathBuf, String> {
    preference(data, "blend", None)?
        .filter(|p| is_blender(p))
        .ok_or_else(|| "invalid-app".into())
}

#[tauri::command(async)]
pub(crate) fn preview_app(
    app: AppHandle,
    state: State<'_, AppState>,
    id: i64,
    action: String,
) -> Result<Option<PathBuf>, String> {
    let a = asset(&state, id)?;
    let ext = a.ext.clone();
    if ext.is_empty() || ext.len() > 32 || !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("extension".into());
    }
    let change = match action.as_str() {
        "choose" | "choose-blender" if action == "choose" || ext == "blend" => {
            let Some(picked) = app.dialog().file().blocking_pick_file() else {
                return preference(&state.data_dir, &ext, None);
            };
            let path = picked.into_path().map_err(err)?;
            if !app_path(&path) || (action == "choose-blender" && !is_blender(&path)) {
                return Err("invalid-app".into());
            }
            Some(Some(path))
        }
        "clear" => Some(None),
        "blender" if ext == "blend" => None,
        "open" | "get" => None,
        _ => return Err("action".into()),
    };
    let path = if action == "blender" {
        Some(blender_path(&state.data_dir)?)
    } else {
        preference(&state.data_dir, &ext, change)?
    };
    if action == "open" || action == "blender" {
        let program = path.as_deref().filter(|p| app_path(p)).ok_or("invalid-app")?;
        let file = checked_source(a).map_err(|_| "changed")?;
        #[cfg(target_os = "macos")]
        let mut command = {
            let mut cmd = Command::new("/usr/bin/open");
            cmd.arg("-a").arg(program);
            cmd
        };
        #[cfg(not(target_os = "macos"))]
        let mut command = Command::new(program);
        if action == "blender" {
            #[cfg(target_os = "macos")]
            command.args(["-n", "--args"]);
            command.arg("--disable-autoexec");
        }
        let mut child = command.arg(file).spawn().map_err(err)?;
        std::thread::spawn(move || {
            let _ = child.wait();
        });
    }
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_preferences_are_by_format_and_clearable() {
        let data = tempfile::tempdir().unwrap();
        let d = data.path();
        let first = d.join("App with spaces");
        assert!(preference(d, "md", None).unwrap().is_none());
        preference(d, "md", Some(Some(first.clone()))).unwrap();
        preference(d, "txt", Some(Some(d.join("Other")))).unwrap();
        assert_eq!(preference(d, "md", None).unwrap(), Some(first));
        assert_eq!(preference(d, "md", Some(None)).unwrap(), None);
        assert_eq!(preference(d, "txt", None).unwrap(), Some(d.join("Other")));
        assert!(!app_path(Path::new("editor")));
    }

    #[test]
    fn default_application_cannot_execute_code() {
        for ext in ["js", "py", "cs", "lua", "html", "htm", "exe", "sh", "unknown"] {
            assert!(!can_open_default(ext));
        }
        assert!(can_open_default("md"));
        assert!(can_open_default("pdf"));
        assert!(can_open_default("blend"));
    }
}
