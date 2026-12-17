//! Per-user Explorer verbs and the handoff from both cold starts and subsequent launches.
use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use windows_sys::Win32::UI::Shell::{SHCNE_ASSOCCHANGED, SHCNF_IDLIST, SHChangeNotify};
use winreg::{RegKey, enums::HKEY_CURRENT_USER};

use crate::{AppState, Asset, err, kind, path_key, tray};

const IMPORT: &str = "--import-folder";
const PREVIEW: &str = "--preview-file";

#[derive(Debug, PartialEq)]
enum Request {
    Folder(PathBuf),
    Preview(PathBuf),
}

fn parse(args: &[String]) -> Option<Request> {
    let [_, flag, path] = args else { return None };
    let path = PathBuf::from(path);
    if !path.is_absolute() {
        return None;
    }
    match flag.as_str() {
        IMPORT => Some(Request::Folder(path)),
        PREVIEW => Some(Request::Preview(path)),
        _ => None,
    }
}

#[derive(Default)]
pub struct Requests(Mutex<VecDeque<Request>>);

impl Requests {
    pub fn initial() -> Self {
        let args = std::env::args_os()
            .map(|a| a.to_string_lossy().into_owned())
            .collect::<Vec<_>>();
        Self(Mutex::new(parse(&args).into_iter().collect()))
    }
}

pub fn relaunch(app: &AppHandle, args: Vec<String>, _cwd: String) {
    // Launching the executable always restores it. Only the global shortcut toggles the tray.
    if let Err(error) = tray::restore(app) {
        eprintln!("Restore Mimikit: {error}");
    }
    if let Some(request) = parse(&args) {
        app.state::<Requests>().0.lock().unwrap().push_back(request);
        // The event is just a wake-up. A launch while the webview is loading stays queued.
        let _ = app.emit("explorer-request", ());
    }
}

fn desktops() -> Vec<PathBuf> {
    dirs::desktop_dir()
        .into_iter()
        .chain(std::env::var_os("PUBLIC").map(|p| PathBuf::from(p).join("Desktop")))
        .collect()
}

fn importable(path: &Path, desktops: &[PathBuf]) -> bool {
    path.is_absolute()
        && path.parent().is_some()
        && !desktops.iter().any(|p| {
            let desktop = dunce::canonicalize(p).unwrap_or_else(|_| p.clone());
            path_key(&path.to_string_lossy()) == path_key(&desktop.to_string_lossy())
        })
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Skipped,
    Error { message: String },
    Folder { path: String },
    Preview { asset: Box<Asset> },
}

// Negative ids are session-only. Never insert the parent folder, temporary rows or tags into SQLite.
static NEXT_ID: AtomicI64 = AtomicI64::new(-1);

fn preview_file(path: &Path) -> Result<Asset, String> {
    let meta = path.metadata().map_err(err)?;
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let kind = kind::kind_of(&ext);
    if !meta.is_file() || kind == "other" {
        return Err("No preview for this file type".into());
    }
    let name = path.file_name().unwrap().to_string_lossy().into_owned();
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_millis() as i64);
    Ok(Asset {
        id: NEXT_ID.fetch_sub(1, Ordering::Relaxed),
        root_id: 0,
        rel_path: name.clone(),
        path: path.display().to_string(),
        name,
        ext,
        kind: kind.into(),
        size: meta.len() as i64,
        mtime,
        cache_stamp: mtime,
        width: None,
        height: None,
        favorite: false,
        hidden: false,
        tags: vec![],
        suggested: vec![],
        rating: 0,
        duration_ms: None,
        sample_rate: None,
        channels: None,
        bits: None,
    })
}

/// The webview can consume requests, but can't supply a path to grant itself access.
#[tauri::command(async)]
pub fn next_explorer_action(
    app: AppHandle,
    requests: State<'_, Requests>,
    state: State<'_, AppState>,
) -> Option<Action> {
    let request = requests.0.lock().unwrap().pop_front()?;
    Some(resolve(&app, &state, request).unwrap_or_else(|message| Action::Error { message }))
}

fn resolve(app: &AppHandle, state: &AppState, request: Request) -> Result<Action, String> {
    match request {
        Request::Folder(path) => {
            // Don't rely on Explorer's AppliesTo filtering. Resolve aliases, junctions and ".." first.
            let dir = dunce::canonicalize(path).map_err(err)?;
            if !dir.is_dir() || !importable(&dir, &desktops()) {
                return Ok(Action::Skipped);
            }
            Ok(Action::Folder {
                path: dir.display().to_string(),
            })
        }
        Request::Preview(path) => {
            let path = dunce::canonicalize(path).map_err(err)?;
            let asset = preview_file(&path)?;
            let scope = app.asset_protocol_scope();
            scope.allow_file(&path).map_err(err)?;
            for dependency in crate::copy::preview_dependencies(&asset) {
                scope.allow_file(dependency).map_err(err)?;
            }
            *state.external_preview.lock().unwrap() = Some(asset.clone());
            Ok(Action::Preview { asset: Box::new(asset) })
        }
    }
}

fn exclusions() -> String {
    // Directory\Background can also be queried for the desktop or the open root of a drive.
    let paths = desktops()
        .into_iter()
        .map(|p| p.display().to_string())
        .chain(('A'..='Z').map(|drive| format!("{drive}:\\")));
    paths
        .map(|p| format!(r#"NOT System.ParsingPath:="{p}""#))
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn set_value(key: &RegKey, name: &str, value: &str) -> io::Result<bool> {
    if key.get_value::<String, _>(name).as_deref().ok() == Some(value) {
        return Ok(false);
    }
    key.set_value(name, &value)?;
    Ok(true)
}

struct Menus<'a> {
    classes: &'a RegKey,
    exe: &'a str,
    changed: bool,
}

impl Menus<'_> {
    fn verb(&mut self, key: &str, label: Option<&str>, args: &str, applies_to: Option<&str>) -> io::Result<()> {
        let command = format!(r#""{}" {}"#, self.exe, args);
        let Some(label) = label else {
            // An old uninstaller must not remove a newer installation's verbs.
            let current = match self.classes.open_subkey(format!(r"{key}\command")) {
                Ok(key) => key.get_value::<String, _>("")?,
                Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(e),
            };
            if current.eq_ignore_ascii_case(&command) {
                self.classes.delete_subkey_all(key)?;
                self.changed = true;
            }
            return Ok(());
        };
        let (verb, _) = self.classes.create_subkey(key)?;
        self.changed |= set_value(&verb, "", label)?;
        self.changed |= set_value(&verb, "Icon", &format!(r#""{}",0"#, self.exe))?;
        self.changed |= set_value(&verb, "MultiSelectModel", "Single")?;
        if let Some(filter) = applies_to {
            self.changed |= set_value(&verb, "AppliesTo", filter)?;
        }
        let (cmd, _) = verb.create_subkey("command")?;
        self.changed |= set_value(&cmd, "", &command)?;
        Ok(())
    }

    fn sync(&mut self, folder: Option<&str>, preview: Option<&str>) -> io::Result<()> {
        let filter = exclusions();
        self.verb(
            r"Directory\shell\Mimikit.Import",
            folder,
            &format!(r#"{IMPORT} "%1""#),
            Some(&filter),
        )?;
        self.verb(
            r"Directory\Background\shell\Mimikit.Import",
            folder,
            &format!(r#"{IMPORT} "%V""#),
            Some(&filter),
        )?;
        for ext in kind::EXTENSIONS {
            let key = format!(r"SystemFileAssociations\.{ext}\shell\Mimikit.Preview");
            self.verb(&key, preview, &format!(r#"{PREVIEW} "%1""#), None)?;
        }
        Ok(())
    }
}

#[tauri::command(async)]
pub fn set_explorer_menus(folder: Option<String>, preview: Option<String>) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(err)?;
    let (classes, _) = RegKey::predef(HKEY_CURRENT_USER)
        .create_subkey(r"Software\Classes")
        .map_err(err)?;
    let mut menus = Menus {
        classes: &classes,
        exe: &exe.to_string_lossy(),
        changed: false,
    };
    let result = menus.sync(folder.as_deref(), preview.as_deref());
    if menus.changed {
        // SHCNE_ASSOCCHANGED takes no item pointers.
        unsafe {
            SHChangeNotify(
                SHCNE_ASSOCCHANGED as i32,
                SHCNF_IDLIST,
                std::ptr::null(),
                std::ptr::null(),
            )
        };
    }
    result.map_err(err)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn only_explicit_absolute_requests_are_forwarded() {
        let request = |args: &[&str]| parse(&args.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        let path = r"D:\Assets & 素材\场景 01.PNG";
        assert_eq!(
            request(&["mimikit", PREVIEW, path]),
            Some(Request::Preview(path.into()))
        );
        assert_eq!(request(&["mimikit", IMPORT, path]), Some(Request::Folder(path.into())));
        assert_eq!(request(&["mimikit"]), None);
        assert_eq!(request(&["mimikit", "mcp"]), None);
        assert_eq!(request(&["mimikit", PREVIEW, "relative.txt"]), None);
        assert_eq!(request(&["mimikit", IMPORT, path, "--extra"]), None);
    }

    #[test]
    fn excludes_desktops_and_drive_or_share_roots_only() {
        let desktops = [
            PathBuf::from(r"D:\Redirected Desktop"),
            PathBuf::from(r"C:\Users\Public\Desktop"),
        ];
        for dir in [
            r"D:\",
            r"\\server\share\",
            r"d:\REDIRECTED DESKTOP\",
            r"C:\Users\Public\Desktop",
        ] {
            assert!(!importable(Path::new(dir), &desktops), "{dir}");
        }
        for dir in [r"D:\Redirected Desktop\Sprites", r"C:\assets", r"\\server\share\assets"] {
            assert!(importable(Path::new(dir), &desktops), "{dir}");
        }
        for desktop in super::desktops() {
            if let Ok(dir) = dunce::canonicalize(desktop) {
                assert!(!importable(&dir, &super::desktops()));
            }
        }
    }

    #[test]
    fn previews_are_ephemeral_and_scoped_to_supported_files() {
        let dir = tempfile::tempdir().unwrap();
        let files = dir.path();
        let unique: std::collections::HashSet<_> = kind::EXTENSIONS.iter().copied().collect();
        assert_eq!(unique.len(), kind::EXTENSIONS.len());
        assert!(unique.iter().all(|ext| kind::kind_of(ext) != "other"));
        for (name, kind) in [
            ("效果.PNG", "image"),
            ("file.txt", "text"),
            ("s.aiff", "audio"),
            ("a.fbx", "model"),
        ] {
            let path = files.join(name);
            fs::write(&path, "abc").unwrap();
            let asset = preview_file(&path).unwrap();
            assert!(asset.id < 0 && asset.root_id == 0);
            assert_eq!((asset.name.as_str(), asset.kind.as_str(), asset.size), (name, kind, 3));
            assert_ne!(asset.id, preview_file(&path).unwrap().id);
        }
        let exe = files.join("run.exe");
        fs::write(&exe, []).unwrap();
        assert!(preview_file(&exe).is_err());
        assert!(preview_file(files).is_err());
        assert!(preview_file(&files.join("missing.png")).is_err());
    }

    #[test]
    fn only_local_model_dependencies_are_granted() {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap().join("model");
        fs::create_dir_all(root.join("materials")).unwrap();
        fs::write(dir.path().join("outside.png"), []).unwrap();
        fs::write(root.join("private.txt"), []).unwrap();
        fs::write(root.join("color 1.png"), []).unwrap();
        fs::write(root.join("mesh.bin"), []).unwrap();
        fs::write(
            root.join("materials/a.mtl"),
            "map_Kd ../color 1.png\nmap_Ka ../../outside.png\nmap_Ks ../private.txt",
        )
        .unwrap();
        fs::write(root.join("mesh.obj"), "mtllib materials/a.mtl").unwrap();
        fs::write(root.join("mesh.gltf"), r#"{"buffers":[{"uri":"mesh.bin"}],"images":[{"uri":"color%201.png"},{"uri":"../outside.png"},{"uri":"private.txt"}]}"#).unwrap();
        for (name, sidecar) in [("mesh.obj", "materials/a.mtl"), ("mesh.gltf", "mesh.bin")] {
            let model = preview_file(&root.join(name)).unwrap();
            let paths = crate::copy::preview_dependencies(&model);
            assert_eq!(paths.len(), 2);
            assert!(paths.contains(&root.join(sidecar)) && paths.contains(&root.join("color 1.png")));
        }
    }
}
