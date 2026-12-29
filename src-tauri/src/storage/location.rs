//! Relocation is copy, verify, then publish one small preference outside library backups.
//! The source stays usable if copying fails or the new volume later disappears.
use super::*;
use std::io::Read;

#[derive(Clone, Default, Serialize, Deserialize)]
pub(super) struct Config {
    pub limit: u64,
    current: Option<Location>,
    pub previous: Option<Location>,
}

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Location {
    path: PathBuf,
    identity: String,
}

impl Location {
    fn inspect(path: &Path) -> Result<Self, String> {
        directory(path)?;
        let mut id = String::new();
        for p in [path.to_owned(), path.join("thumbs"), path.join("previews")] {
            let meta = fs::symlink_metadata(&p).map_err(err)?;
            if !meta.is_dir() || linked(&meta) {
                return Err(UNSAFE.into());
            }
            id.push_str(&format!("{:?}", get_file_id(p).map_err(err)?));
        }
        Ok(Self {
            path: path.to_owned(),
            identity: id,
        })
    }
    pub(super) fn validate(&self, path: &Path) -> Result<(), String> {
        if path != self.path || Self::inspect(path)?.identity != self.identity {
            return Err(CHANGED.into());
        }
        Ok(())
    }
    fn usable(&self, default: &Path, data: &Path, protected: &[PathBuf]) -> bool {
        (self.path == default
            || (self
                .path
                .file_name()
                .is_some_and(|n| n.to_string_lossy().starts_with("Mimikit-cache-"))
                && !intersects(&self.path, data)
                && !intersects(&self.path, default)))
            && self.validate(&self.path).is_ok()
            && !protected.iter().any(|p| intersects(&self.path, p))
    }
}

pub(super) fn intersects(a: &Path, b: &Path) -> bool {
    if crate::overlaps(&a.to_string_lossy(), &b.to_string_lossy()) {
        return true;
    }
    if let (Ok(a), Ok(b)) = (a.canonicalize(), b.canonicalize())
        && crate::overlaps(&a.to_string_lossy(), &b.to_string_lossy())
    {
        return true;
    }
    // Different device names can still refer to the same volume.
    let contains = |parent: &Path, child: &Path| {
        get_file_id(parent).is_ok_and(|id| child.ancestors().any(|p| get_file_id(p).is_ok_and(|other| id == other)))
    };
    contains(a, b) || contains(b, a)
}

pub(super) fn protected(c: &Connection) -> Result<Vec<PathBuf>, String> {
    c.prepare("SELECT path FROM roots UNION SELECT path FROM projects")
        .map_err(err)?
        .query_map([], |r| r.get::<_, String>(0).map(PathBuf::from))
        .map_err(err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(err)
}

fn config_path(data: &Path) -> PathBuf {
    data.join("preview-storage.json")
}

impl Config {
    pub fn save(&self, data: &Path) -> Result<(), String> {
        let mut file = tempfile::NamedTempFile::new_in(data).map_err(err)?;
        serde_json::to_writer(&mut file, self).map_err(err)?;
        file.as_file().sync_all().map_err(err)?;
        file.into_temp_path().persist(config_path(data)).map_err(err)?;
        Ok(())
    }
}

#[cfg(windows)]
pub(crate) fn available(path: &Path) -> Result<u64, String> {
    use std::os::windows::ffi::OsStrExt;
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: NUL-terminated directory and one writable output. Both optional outputs are null.
    let ok = unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            name.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(err(std::io::Error::last_os_error()));
    }
    Ok(bytes)
}

#[cfg(unix)]
pub(crate) fn available(path: &Path) -> Result<u64, String> {
    use std::os::unix::ffi::OsStrExt;
    let name = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(err)?;
    let mut stats = std::mem::MaybeUninit::uninit();
    // SAFETY: statvfs initializes the output on success.
    let stats = unsafe {
        if libc::statvfs(name.as_ptr(), stats.as_mut_ptr()) != 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
        stats.assume_init()
    };
    #[allow(clippy::unnecessary_cast)]
    Ok((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64))
}

fn digest(path: &Path) -> Result<blake3::Hash, String> {
    let mut input = File::open(path).map_err(err)?;
    let mut hash = blake3::Hasher::new();
    let mut buffer = [0; 65536];
    loop {
        let n = input.read(&mut buffer).map_err(err)?;
        if n == 0 {
            return Ok(hash.finalize());
        }
        hash.update(&buffer[..n]);
    }
}

fn copy_cache(parent: &Path, entries: &[Entry], free: u64) -> Result<tempfile::TempDir, String> {
    directory(parent)?;
    if fs::metadata(parent).map_err(err)?.permissions().readonly() {
        return Err(UNSAFE.into());
    }
    let total = entries.iter().map(|e| e.size).sum::<u64>();
    if free < total.saturating_add(16 * MIB) {
        return Err(LOW_SPACE.into());
    }
    let temp = tempfile::Builder::new()
        .prefix("Mimikit-cache-")
        .tempdir_in(parent)
        .map_err(err)?;
    for name in ["thumbs", "previews"] {
        fs::create_dir(temp.path().join(name)).map_err(err)?;
    }
    for entry in entries {
        let src = &entry.path;
        if !entry.unchanged() {
            return Err(CHANGED.into());
        }
        let out = temp
            .path()
            .join(if entry.thumb { "thumbs" } else { "previews" })
            .join(src.file_name().unwrap());
        let mut input = File::open(src).map_err(err)?;
        let mut output = File::create_new(&out).map_err(err)?;
        let copied = std::io::copy(&mut input, &mut output).map_err(err)?;
        output.sync_all().map_err(err)?;
        drop(output);
        if copied != entry.size || digest(&out)? != digest(src)? || !entry.unchanged() {
            return Err(CHANGED.into());
        }
    }
    Ok(temp)
}

impl Storage {
    pub fn open(default: PathBuf, data: &Path, db: &Connection) -> Result<Self, String> {
        let path = config_path(data);
        let config = regular(&path)
            .and_then(|_| fs::read(path).ok())
            .and_then(|s| serde_json::from_slice::<Config>(&s).ok())
            .unwrap_or_default();
        let mut fallback = false;
        let location = if let Some(current) = &config.current {
            let paths = protected(db)?;
            if current.usable(&default, data, &paths) {
                current.clone()
            } else {
                fallback = true;
                config
                    .previous
                    .clone()
                    .filter(|p| p.usable(&default, data, &paths))
                    .unwrap_or(Location::inspect(&default)?)
            }
        } else {
            Location::inspect(&default)?
        };
        let base = location.path.clone();
        Ok(Self {
            journal: journal(data, &base),
            writer: Mutex::default(),
            base,
            default,
            location,
            config: Mutex::new(config),
            operation: Mutex::new(()),
            pins: Mutex::default(),
            fallback,
        })
    }

    pub fn excludes(&self, path: &Path) -> bool {
        let cfg = self.config.lock().unwrap();
        [&self.default, &self.base]
            .into_iter()
            .chain(cfg.previous.iter().chain(&cfg.current).map(|p| &p.path))
            .any(|p| intersects(path, p))
    }

    fn switch(&self, state: &AppState, parent: Option<PathBuf>) -> Result<(), String> {
        let _op = self.operation.try_lock().map_err(|_| BUSY)?;
        let mut config = self.config.lock().unwrap().clone();
        let paths = protected(&state.db.lock().unwrap())?;
        let mut staged = None;
        let target = if let Some(parent) = parent {
            directory(&parent)?;
            if self.excludes(&parent)
                || intersects(&parent, &state.data_dir)
                || paths.iter().any(|p| intersects(&parent, p))
            {
                return Err(UNSAFE.into());
            }
            if paths.iter().any(|p| intersects(&self.base, p)) {
                return Err(UNSAFE.into());
            }
            let entries = managed(state)?;
            let dir = copy_cache(&parent, &entries, available(&parent)?)?;
            let location = Location::inspect(dir.path())?;
            // Carry ownership and LRU order across the copy, never an old file identity.
            let mut log = File::create_new(journal(&state.data_dir, dir.path())).map_err(err)?;
            for e in &entries {
                let out = dir
                    .path()
                    .join(if e.thumb { "thumbs" } else { "previews" })
                    .join(e.path.file_name().unwrap());
                let next = Entry::read(&out, e.thumb).ok_or(CHANGED)?;
                writeln!(log, "{} {}", next.token, e.used).map_err(err)?;
            }
            log.sync_all().map_err(err)?;
            staged = Some(dir);
            location
        } else if self.fallback {
            self.location.clone()
        } else {
            config.previous.clone().ok_or(UNSAFE)?
        };
        let db = state.db.lock().unwrap();
        if !target.usable(&self.default, &state.data_dir, &protected(&db)?) {
            return Err(UNSAFE.into());
        }
        config.previous = (!self.fallback || staged.is_some()).then(|| self.location.clone());
        config.current = (target.path != self.default).then_some(target);
        // A crash before publication leaves the current location selected. Afterwards
        // the destination is complete, and the previous directory is still intact.
        if let Some(dir) = staged {
            let _ = dir.keep();
        }
        config.save(&state.data_dir)?;
        *self.config.lock().unwrap() = config;
        Ok(())
    }
}

fn journal(data: &Path, base: &Path) -> PathBuf {
    data.join(format!("preview-{}.log", &hash_name(base).to_hex()[..16]))
}

#[tauri::command]
pub async fn relocate_cache(app: AppHandle, parent: Option<PathBuf>) -> Result<(), String> {
    let worker = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = worker.state::<AppState>();
        state.storage.switch(&state, parent)
    })
    .await
    .map_err(err)??;
    app.restart()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::tests::Fixture;
    #[test]
    fn low_space_read_only_and_interruption_preserve_the_old_selection() {
        let f = Fixture::new();
        f.put(3);
        f.put(4);
        let entries = f.storage().inventory().unwrap();
        assert_eq!(copy_cache(&f.target, &entries, 0).unwrap_err(), LOW_SPACE);
        let permissions = fs::metadata(&f.target).unwrap().permissions();
        let mut read_only = permissions.clone();
        read_only.set_readonly(true);
        fs::set_permissions(&f.target, read_only).unwrap();
        assert!(copy_cache(&f.target, &entries, u64::MAX).is_err());
        fs::set_permissions(&f.target, permissions).unwrap();
        fs::write(&entries[1].path, "changed before second copy").unwrap();
        assert!(copy_cache(&f.target, &entries, u64::MAX).is_err());
        assert_eq!(fs::read_dir(&f.target).unwrap().count(), 0);
        assert_eq!(f.storage().base, f.base);
        assert!(intersects(&f.source, &f.source.join("child")));
    }

    #[test]
    fn verified_copy_can_switch_and_roll_back_after_a_volume_disappears() {
        let f = Fixture::new();
        let file = f.put(1);
        let s = f.storage();
        let staged = copy_cache(&f.target, &s.inventory().unwrap(), available(&f.target).unwrap()).unwrap();
        assert_eq!(
            digest(&file).unwrap(),
            digest(&staged.path().join("thumbs").join(file.file_name().unwrap())).unwrap()
        );
        assert_eq!(f.storage().base, f.base);
        let target = staged.keep();
        let cfg = Config {
            limit: 128 * MIB,
            current: Some(Location::inspect(&target).unwrap()),
            previous: Some(s.location),
        };
        cfg.save(&f.data).unwrap();
        assert_eq!(f.storage().base, target);
        assert!(
            !cfg.current
                .as_ref()
                .unwrap()
                .usable(&f.base, &f.data, std::slice::from_ref(&f.target))
        );
        fs::rename(&target, f.target.join("disconnected")).unwrap();
        let recovered = f.storage();
        assert!(recovered.fallback);
        assert_eq!(recovered.base, f.base);
        assert_eq!(recovered.config.lock().unwrap().limit, 128 * MIB);
        assert!(file.is_file());
    }
}
