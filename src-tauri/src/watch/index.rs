//! Windows and macOS use file IDs to pair the two halves of a rename.
//! The debouncer's default cache recursively opens every path before it returns
//! from watch(), even ignored trees. Seed it from our cancellable walk instead.
use notify_debouncer_full::{
    FileIdCache,
    file_id::{FileId, get_file_id},
    notify::RecursiveMode,
};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

// Linux supplies rename cookies and needs no extra IDs.
const TRACK_IDS: bool = cfg!(any(windows, target_os = "macos"));

#[derive(Clone)]
pub(crate) struct Index {
    root: Arc<Path>,
    paths: Arc<Mutex<BTreeMap<PathBuf, FileId>>>,
}

impl Index {
    pub(super) fn new(root: PathBuf) -> Self {
        Self {
            root: root.into(),
            paths: Default::default(),
        }
    }

    pub(crate) fn folder(&self, path: &Path) {
        if TRACK_IDS && let Ok(id) = get_file_id(path) {
            self.paths.lock().unwrap().insert(path.to_owned(), id);
        }
    }

    pub(crate) fn file(&self, path: &Path, identity: Option<&str>) {
        if TRACK_IDS && let Some(id) = identity.and_then(decode) {
            self.paths.lock().unwrap().insert(path.to_owned(), id);
        }
    }
}

// The scanner has already obtained (or safely reused) the identity. No second open.
fn decode(identity: &str) -> Option<FileId> {
    let (kind, rest) = identity.split_once(':')?;
    let (volume, id) = rest.split_once(':')?;
    let volume = u64::from_str_radix(volume, 16).ok()?;
    match kind {
        "win128" => Some(FileId::new_high_res(volume, u128::from_str_radix(id, 16).ok()?)),
        "win64" => Some(FileId::new_low_res(
            volume.try_into().ok()?,
            u64::from_str_radix(id, 16).ok()?,
        )),
        "unix" => Some(FileId::new_inode(volume, u64::from_str_radix(id, 16).ok()?)),
        _ => None,
    }
}

impl FileIdCache for Index {
    fn cached_file_id(&self, path: &Path) -> Option<impl AsRef<FileId>> {
        TRACK_IDS
            .then(|| self.paths.lock().unwrap().get(path).copied())
            .flatten()
    }

    fn add_path(&mut self, path: &Path, _mode: RecursiveMode) {
        // Registering the root is constant work. Live events need only their own
        // identity. Reconciliation supplies descendants of new or moved folders.
        if !TRACK_IDS || path == &*self.root || crate::scan::rel_of(&self.root, path).is_none() {
            return;
        }
        if path.symlink_metadata().is_ok_and(|m| !crate::storage::linked(&m)) {
            self.folder(path);
        }
    }

    fn remove_path(&mut self, path: &Path) {
        if !TRACK_IDS {
            return;
        }
        let mut paths = self.paths.lock().unwrap();
        // Path ordering groups descendants. Avoid scanning the entire library
        // on every single file removal.
        let descendants: Vec<_> = paths
            .range(path.to_owned()..)
            .take_while(|(p, _)| p.starts_with(path))
            .map(|(p, _)| p.clone())
            .collect();
        for entry in descendants {
            paths.remove(&entry);
        }
    }

    fn rescan(&mut self, _: &[(PathBuf, RecursiveMode)]) {
        // A lost-event flag queues a full scan. Do no traversal on the event thread.
        self.paths.lock().unwrap().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn registration_does_not_open_descendants_and_scan_seeds_rename_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("art");
        let ignored = tmp.path().join("node_modules");
        std::fs::create_dir(&dir).unwrap();
        std::fs::create_dir(&ignored).unwrap();
        let photo = dir.join("photo.png");
        let junk = ignored.join("junk.js");
        std::fs::write(&photo, b"test").unwrap();
        std::fs::write(&junk, b"test").unwrap();
        let mut index = Index::new(tmp.path().to_owned());
        index.add_path(tmp.path(), RecursiveMode::Recursive);
        index.add_path(&junk, RecursiveMode::Recursive);
        assert!(index.paths.lock().unwrap().is_empty());
        let scanner = index.clone();
        scanner.folder(&dir);
        assert!(index.cached_file_id(&photo).is_none());
        #[cfg(windows)]
        let identity = crate::scan::file_identity(&photo);
        #[cfg(unix)]
        let identity = crate::scan::file_identity(&photo.metadata().unwrap());
        assert_eq!(identity.as_deref().and_then(decode), get_file_id(&photo).ok());
        scanner.file(&photo, identity.as_deref());
        let old = index.cached_file_id(&photo).map(|id| *id.as_ref());
        assert_eq!(old.is_some(), TRACK_IDS);
        let moved = tmp.path().join("art-new");
        std::fs::rename(&photo, &moved).unwrap();
        index.add_path(&moved, RecursiveMode::Recursive);
        index.remove_path(&dir);
        assert!(index.cached_file_id(&photo).is_none());
        assert_eq!(index.cached_file_id(&moved).map(|id| *id.as_ref()), old);
        index.rescan(&[]);
        assert!(index.paths.lock().unwrap().is_empty());
    }

    #[test]
    fn identities_keep_their_format_and_volume() {
        assert_eq!(decode("win64:a:10"), Some(FileId::new_low_res(10, 16)));
        assert_eq!(decode("win128:a:10"), Some(FileId::new_high_res(10, 16)));
        assert_eq!(decode("unix:b:10"), Some(FileId::new_inode(11, 16)));
        assert_eq!(decode("win64:fffffffff:10"), None);
        assert_eq!(decode("unknown:2:3"), None);
    }
}
