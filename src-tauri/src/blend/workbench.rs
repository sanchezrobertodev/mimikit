//! A single, explicitly requested Workbench still from a disposable copy.
//! Neither discovery nor a cache lookup runs a process.
use crate::{AppState, Asset, archive::index::identity, document, err, preview_app, preview_cache, storage, thumbs};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const INPUT: u64 = 256 * 1024 * 1024;
const OUTPUT: u64 = 4 * 1024 * 1024;
const TIME: Duration = Duration::from_secs(45);
const CHANGED: &str = "changed";
const FAILED: &str = "failed";

struct Job {
    request: String,
    stop: Arc<AtomicBool>,
}
static ACTIVE: Mutex<Option<Job>> = Mutex::new(None);

struct Guard;
impl Drop for Guard {
    fn drop(&mut self) {
        *ACTIVE.lock().unwrap() = None;
    }
}

#[derive(serde::Serialize)]
pub(super) struct Status {
    revision: String,
    cached: Option<PathBuf>,
}

fn revision(file: &File, asset: &Asset) -> Option<String> {
    let identity = identity(file)?;
    let name = thumbs::cache_name(&asset.path, asset.size, asset.cache_stamp);
    let source = blake3::hash(format!("workbench-v2:{identity}").as_bytes());
    Some(format!("{}.blend.{}.png", &name[..32], &source.to_hex()[..32]))
}

fn matches(a: &Asset, expected: &str) -> Result<File, String> {
    let file = File::open(&a.path).map_err(|_| CHANGED)?;
    if revision(&file, a).as_deref() != Some(expected) {
        return Err(CHANGED.into());
    }
    Ok(file)
}

pub(super) fn status(state: &AppState, a: &Asset) -> Option<Status> {
    if a.size as u64 > INPUT {
        return None;
    }
    let file = File::open(&a.path).ok()?;
    let revision = revision(&file, a)?;
    let path = state.previews_dir.join(&revision);
    let cached = if path
        .symlink_metadata()
        .is_ok_and(|m| m.is_file() && !storage::linked(&m) && m.len() <= OUTPUT)
        && thumbs::valid_png(&path)
    {
        state.storage.protect(&path);
        Some(path)
    } else {
        None
    };
    Some(Status { revision, cached })
}

fn check(stop: &AtomicBool, start: Instant) -> Result<(), String> {
    if stop.load(Ordering::Relaxed) {
        return Err("cancelled".into());
    }
    if start.elapsed() >= TIME {
        return Err("timeout".into());
    }
    Ok(())
}

fn stage_input(src: &mut File, dir: &Path, expected: u64, stop: &AtomicBool, start: Instant) -> Result<(), String> {
    if expected > INPUT {
        return Err("large".into());
    }
    let mut copy = File::create_new(dir.join("input.blend")).map_err(err)?;
    let mut total = 0;
    let mut chunk = vec![0u8; 256 * 1024];
    loop {
        check(stop, start)?;
        let n = src.read(&mut chunk).map_err(err)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > expected {
            return Err(CHANGED.into());
        }
        copy.write_all(&chunk[..n]).map_err(err)?;
    }
    if total != expected {
        return Err(CHANGED.into());
    }
    Ok(())
}

fn isolated(exe: &Path, dir: &Path) -> Command {
    let mut cmd = Command::new(exe);
    // Do not load user extensions, scripts, preferences or Python paths.
    for (name, _) in std::env::vars_os() {
        let upper = name.to_string_lossy().to_ascii_uppercase();
        if upper.starts_with("BLENDER_") || upper.starts_with("PYTHON") {
            cmd.env_remove(name);
        }
    }
    cmd.current_dir(dir)
        .env("BLENDER_USER_RESOURCES", dir.join("user"))
        .env("TMP", dir)
        .env("TEMP", dir)
        .env("TMPDIR", dir)
        .args([
            "--background",
            "--factory-startup",
            "--disable-autoexec",
            "--offline-mode",
            "--threads",
            "2",
            "--python-exit-code",
            "1",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    cmd
}

fn wait(child: &mut Child, dir: &Path, stop: &AtomicBool, start: Instant) -> Result<(), String> {
    loop {
        let budget = check(stop, start).and_then(|_| {
            if dir
                .join("preview.png")
                .symlink_metadata()
                .is_ok_and(|m| m.len() > OUTPUT || storage::linked(&m))
            {
                return Err("large".into());
            }
            Ok(())
        });
        if let Err(e) = budget {
            let _ = child.kill();
            let _ = child.wait();
            return Err(e);
        }
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(_)) => {
                let mut reason = String::new();
                if let Ok(file) = File::open(dir.join("reason.txt")) {
                    let _ = file.take(32).read_to_string(&mut reason);
                }
                return Err(match reason.as_str() {
                    "unsupported" | "empty" | "large" => reason,
                    _ => FAILED.into(),
                });
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(80)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(FAILED.into());
            }
        }
    }
}

fn render(exe: &Path, dir: &Path, stop: &AtomicBool, start: Instant) -> Result<image::DynamicImage, String> {
    check(stop, start)?;
    let script = dir.join("workbench.py");
    fs::write(&script, include_str!("workbench.py")).map_err(err)?;
    let mut child = isolated(exe, dir)
        .arg("--python")
        .arg(script)
        .spawn()
        .map_err(|_| "invalid-app")?;
    wait(&mut child, dir, stop, start)?;
    let out = dir.join("preview.png");
    let m = out.symlink_metadata().map_err(|_| FAILED)?;
    if !m.is_file() || storage::linked(&m) || m.len() > OUTPUT || !crate::scan::recovery::single_link(&out) {
        return Err(FAILED.into());
    }
    let mut reader = image::ImageReader::with_format(
        std::io::BufReader::new(File::open(out).map_err(err)?),
        image::ImageFormat::Png,
    );
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(768);
    limits.max_image_height = Some(768);
    limits.max_alloc = Some(12 * 1024 * 1024);
    reader.limits(limits);
    let img = reader.decode().map_err(|_| FAILED)?;
    if img.width() != 768 || img.height() != 768 {
        return Err(FAILED.into());
    }
    Ok(img)
}

fn generate(state: &AppState, id: i64, expected: String, stop: Arc<AtomicBool>) -> Result<PathBuf, String> {
    let start = Instant::now();
    let generation = *state.preview_generation.read().unwrap();
    let a = crate::asset(state, id)?;
    if a.ext != "blend" {
        return Err(CHANGED.into());
    }
    document::check(state, &a)?;
    let mut file = matches(&a, &expected)?;
    let program = preview_app::blender_path(&state.data_dir)?;
    #[cfg(target_os = "macos")]
    let program = program.join("Contents/MacOS/Blender");
    let temp = tempfile::Builder::new()
        .prefix("mimikit-workbench-")
        .tempdir()
        .map_err(err)?;
    stage_input(&mut file, temp.path(), a.size as u64, &stop, start)?;
    matches(&a, &expected)?;
    let img = render(&program, temp.path(), &stop, start)?;
    let current = crate::asset(state, id)?;
    document::check(state, &current)?;
    matches(&current, &expected)?;
    let _guard = preview_cache::check_generation(state, generation)?;
    check(&stop, start)?;
    storage::directory(&state.previews_dir)?;
    // The revision is constructed by the backend and has been matched again.
    let out = state
        .previews_dir
        .join(revision(&file, &a).filter(|key| key == &expected).ok_or(CHANGED)?);
    thumbs::save(&img, &out)?;
    state.storage.protect(&out);
    Ok(out)
}

#[tauri::command]
pub(crate) async fn generate_blend_preview(
    app: AppHandle,
    id: i64,
    request: String,
    revision: String,
    trusted: bool,
) -> Result<PathBuf, String> {
    if !trusted || request.is_empty() || request.len() > 64 {
        return Err("trusted".into());
    }
    let stop = Arc::new(AtomicBool::new(false));
    {
        let mut slot = ACTIVE.lock().unwrap();
        if slot.is_some() {
            return Err("busy".into());
        }
        *slot = Some(Job {
            request,
            stop: stop.clone(),
        });
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = Guard;
        generate(&app.state::<AppState>(), id, revision, stop)
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub(crate) fn cancel_blend_preview(request: String) {
    if let Some(job) = ACTIVE.lock().unwrap().as_ref().filter(|j| j.request == request) {
        job.stop.store(true, Ordering::Relaxed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_app_bad_version_size_and_cancellation_keep_sources_untouched() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("scene.blend");
        fs::write(&path, b"first").unwrap();
        let mut source = File::open(&path).unwrap();
        let stop = AtomicBool::new(false);
        let start = Instant::now();
        assert!(preview_app::blender_path(d.path()).is_err());
        let flags = isolated(Path::new("blender"), d.path());
        let args = flags.get_args().collect::<Vec<_>>();
        for required in ["--disable-autoexec", "--factory-startup", "--offline-mode"] {
            assert!(args.contains(&std::ffi::OsStr::new(required)));
        }
        assert_eq!(check(&stop, start - TIME).unwrap_err(), "timeout");
        assert_eq!(
            stage_input(&mut source, d.path(), INPUT + 1, &stop, start).unwrap_err(),
            "large"
        );
        stop.store(true, Ordering::Relaxed);
        assert_eq!(
            stage_input(&mut source, d.path(), 5, &stop, start).unwrap_err(),
            "cancelled"
        );
        assert_eq!(fs::read(&path).unwrap(), b"first");
        assert!(include_str!("workbench.py").contains("use_scripts=False"));
        assert!(include_str!("workbench.py").contains("stop(\"unsupported\")"));
    }

    #[test]
    fn replacement_invalidates_a_previously_trusted_revision() {
        let d = tempfile::tempdir().unwrap();
        let path = d.path().join("scene.blend");
        fs::write(&path, b"first").unwrap();
        let conn = crate::db::open_memory();
        conn.execute("INSERT INTO roots(path) VALUES(?1)", [d.path().to_string_lossy()])
            .unwrap();
        conn.execute(
            "INSERT INTO assets(root_id,rel_path,name,ext,kind,size,mtime)
            VALUES(1,'scene.blend','scene.blend','blend','model',5,1)",
            [],
        )
        .unwrap();
        let a = crate::db::asset(&conn, 1).unwrap();
        let key = revision(&File::open(&path).unwrap(), &a).unwrap();
        assert!(matches(&a, &key).is_ok());
        fs::rename(&path, d.path().join("old.blend")).unwrap();
        fs::write(&path, b"other").unwrap();
        assert_eq!(matches(&a, &key).unwrap_err(), CHANGED);
    }

    // Opt-in only. Never launch Blender in a regular unit test or during scans.
    #[test]
    #[ignore = "set MIMIKIT_TEST_BLENDER to a trusted local Blender executable"]
    fn disposable_blender_workbench() {
        let exe = PathBuf::from(std::env::var_os("MIMIKIT_TEST_BLENDER").unwrap());
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().canonicalize().unwrap();
        let script = dir.join("fixture.py");
        fs::write(
            &script,
            r#"import bpy, pathlib
p=pathlib.Path(__file__).parent
scene=bpy.context.scene
scene.render.filepath=str(p / "forbidden.png")
# Keep the cube linked to a visible path as well as a hidden one. A distant
# copy linked only under a hidden parent must not shrink the camera framing.
hidden=bpy.data.collections.new("Backups")
scene.collection.children.link(hidden)
hidden.hide_render=True
nested=bpy.data.collections.new("Variants")
hidden.children.link(nested)
cube=bpy.data.objects["Cube"]
nested.objects.link(cube)
backup=cube.copy()
backup.location.x=10000
nested.objects.link(backup)
text=bpy.data.texts.new("embedded.py")
text.write("import pathlib; pathlib.Path('embedded-script-ran').touch()")
text.use_module=True
bpy.ops.wm.save_as_mainfile(filepath=str(p / "input.blend"), check_existing=False)
"#,
        )
        .unwrap();
        let stop = AtomicBool::new(false);
        let mut setup = isolated(&exe, &dir).arg("--python").arg(script).spawn().unwrap();
        wait(&mut setup, &dir, &stop, Instant::now()).unwrap();
        let before = fs::read(dir.join("input.blend")).unwrap();
        let img = render(&exe, &dir, &stop, Instant::now()).unwrap();
        let rgba = img.to_rgba8();
        assert!(rgba.pixels().filter(|p| p[3] > 0).count() > rgba.len() / 40);
        assert!(!dir.join("forbidden.png").exists());
        assert!(!dir.join("embedded-script-ran").exists());
        if let Some(path) = std::env::var_os("MIMIKIT_TEST_PREVIEW") {
            img.write_to(&mut File::create_new(path).unwrap(), image::ImageFormat::Png)
                .unwrap();
        }
        assert_eq!(fs::read(dir.join("input.blend")).unwrap(), before);
        let mut running = isolated(&exe, &dir)
            .arg("--python")
            .arg(dir.join("fixture.py"))
            .spawn()
            .unwrap();
        stop.store(true, Ordering::Relaxed);
        assert_eq!(
            wait(&mut running, &dir, &stop, Instant::now()).unwrap_err(),
            "cancelled"
        );
        assert!(running.try_wait().unwrap().is_some());
        let unsupported = dir.join("unsupported.py");
        fs::write(
            &unsupported,
            include_str!("workbench.py").replace("if not (4, 2) <= bpy.app.version[:2] < (6, 0):", "if True:"),
        )
        .unwrap();
        stop.store(false, Ordering::Relaxed);
        let mut probe = isolated(&exe, &dir).arg("--python").arg(unsupported).spawn().unwrap();
        assert_eq!(
            wait(&mut probe, &dir, &stop, Instant::now()).unwrap_err(),
            "unsupported"
        );
    }
}
