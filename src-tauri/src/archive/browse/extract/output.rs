//! Keep the destination pinned for the lifetime of each provisional file.
//! Never follow a link when making a directory or publishing the final name.
use super::*;
use fs::File;

pub(super) struct Directory {
    path: PathBuf,
    base: PathBuf,
    #[cfg(unix)]
    handle: File,
    #[cfg(windows)]
    pins: Vec<File>,
}

fn changed() -> io::Error {
    io::Error::other("Destination changed")
}

impl Directory {
    pub(super) fn open(base: &Path, relative: &str, folders: &mut Folders) -> io::Result<Self> {
        let mut dir = Self::pin(base)?;
        if !dir.current(folders) {
            return Err(changed());
        }
        for name in relative.split('/').filter(|s| !s.is_empty()) {
            let path = dir.path.join(name);
            let create = !folders.contains_key(&path);
            dir.descend(name, create)?;
            if create {
                folders.insert(path, get_file_id(&dir.path)?);
            }
            if !dir.current(folders) {
                return Err(changed());
            }
        }
        Ok(dir)
    }

    pub(super) fn current(&self, folders: &Folders) -> bool {
        #[cfg(unix)]
        if !self.same_directory() {
            return false;
        }
        self.path
            .ancestors()
            .take_while(|p| p.starts_with(&self.base))
            .all(|p| {
                folders
                    .get(p)
                    .is_some_and(|id| get_file_id(p).is_ok_and(|actual| actual == *id))
            })
            && storage::directory(&self.path).is_ok()
    }
}

#[cfg(unix)]
mod unix {
    use super::*;
    use rustix::fs::{self as at, AtFlags, Mode, OFlags};
    use std::os::unix::fs::MetadataExt;

    const DIR: OFlags = OFlags::DIRECTORY
        .union(OFlags::CLOEXEC)
        .union(OFlags::NOFOLLOW)
        .union(OFlags::RDONLY);

    impl Directory {
        pub(super) fn same_directory(&self) -> bool {
            self.handle
                .metadata()
                .and_then(|handle| {
                    self.path
                        .symlink_metadata()
                        .map(|m| (m.dev(), m.ino()) == (handle.dev(), handle.ino()))
                })
                .unwrap_or(false)
        }

        pub(super) fn pin(path: &Path) -> io::Result<Self> {
            let mut handle = File::open("/")?;
            for part in path.iter().skip(1) {
                handle = at::openat(&handle, part, DIR, Mode::empty())?.into();
            }
            Ok(Self {
                path: path.into(),
                base: path.into(),
                handle,
            })
        }

        pub(super) fn descend(&mut self, name: &str, create: bool) -> io::Result<()> {
            if create {
                at::mkdirat(&self.handle, name, Mode::RWXU)?;
            }
            self.handle = at::openat(&self.handle, name, DIR, Mode::empty())?.into();
            self.path.push(name);
            Ok(())
        }

        pub(in super::super) fn create(&self, token: &str) -> io::Result<Temp<'_>> {
            let name = format!(".mimikit-{token}");
            let file = at::openat(
                &self.handle,
                name.as_str(),
                OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::WRONLY,
                Mode::RUSR | Mode::WUSR,
            )?
            .into();
            Ok(Temp {
                file,
                name,
                dir: &self.handle,
            })
        }
    }

    pub(in super::super) struct Temp<'a> {
        pub(in super::super) file: File,
        name: String,
        dir: &'a File,
    }

    impl Temp<'_> {
        #[allow(clippy::unnecessary_cast)] // dev_t and ino_t vary across Unix targets.
        fn owned(&self) -> io::Result<bool> {
            let m = self.file.metadata()?;
            let s = at::statat(self.dir, self.name.as_str(), AtFlags::SYMLINK_NOFOLLOW)?;
            Ok(m.dev() == s.st_dev as u64 && m.ino() == s.st_ino as u64)
        }

        // The temporary file is already in the pinned destination. Publishing it
        // by exclusive rename also works on volumes without hard links.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        fn rename_exclusive(&self, name: &str) -> io::Result<bool> {
            use rustix::io::Errno;
            match at::renameat_with(self.dir, self.name.as_str(), self.dir, name, at::RenameFlags::NOREPLACE) {
                Ok(()) => Ok(true),
                // Older kernels and some filesystems only implement plain rename.
                Err(e) if [Errno::NOSYS, Errno::INVAL, Errno::NOTSUP, Errno::OPNOTSUPP].contains(&e) => Ok(false),
                Err(e) => Err(e.into()),
            }
        }

        pub(in super::super) fn publish(self, name: &str) -> io::Result<()> {
            if !self.owned()? {
                return Err(changed());
            }
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            if self.rename_exclusive(name)? {
                return Ok(());
            }
            // Keep the atomic no-clobber fallback. A check followed by a plain
            // rename could overwrite a file created between those operations.
            at::linkat(self.dir, self.name.as_str(), self.dir, name, AtFlags::empty())?;
            Ok(())
        }
    }

    impl Drop for Temp<'_> {
        fn drop(&mut self) {
            if self.owned().unwrap_or(false) {
                let _ = at::unlinkat(self.dir, self.name.as_str(), AtFlags::empty());
            }
        }
    }

    #[cfg(all(test, any(target_os = "linux", target_os = "macos")))]
    #[test]
    fn exclusive_rename_works_without_linking_and_refuses_late_collisions() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().canonicalize().unwrap();
        let dir = Directory::pin(&path).unwrap();
        let mut first = dir.create("first").unwrap();
        first.file.write_all(b"first").unwrap();
        if first.rename_exclusive("result").unwrap() {
            assert!(!path.join(&first.name).exists());
        } else {
            // A test directory on an older filesystem may require the fallback.
            first.publish("result").unwrap();
            assert_eq!(fs::read(path.join("result")).unwrap(), b"first");
            return;
        }
        drop(first);

        let other = dir.create("other").unwrap();
        assert_eq!(
            other.rename_exclusive("result").unwrap_err().kind(),
            io::ErrorKind::AlreadyExists
        );
        drop(other);
        assert_eq!(fs::read(path.join("result")).unwrap(), b"first");
        assert_eq!(fs::read_dir(path).unwrap().count(), 1);
    }
}

#[cfg(windows)]
mod windows {
    use super::*;
    use std::os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::*;

    // Deny delete sharing on each ancestor, including junction candidates.
    fn lock(path: &Path) -> io::Result<File> {
        let handle = File::options()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let m = handle.metadata()?;
        if !m.is_dir() || storage::linked(&m) {
            return Err(changed());
        }
        Ok(handle)
    }

    impl Directory {
        pub(super) fn pin(path: &Path) -> io::Result<Self> {
            let mut pins = vec![];
            for p in path.ancestors().collect::<Vec<_>>().into_iter().rev() {
                pins.push(lock(p)?);
            }
            Ok(Self {
                path: path.into(),
                base: path.into(),
                pins,
            })
        }

        pub(super) fn descend(&mut self, name: &str, create: bool) -> io::Result<()> {
            self.path.push(name);
            if create {
                fs::create_dir(&self.path)?;
            }
            self.pins.push(lock(&self.path)?);
            Ok(())
        }

        pub(in super::super) fn create(&self, token: &str) -> io::Result<Temp<'_>> {
            let file = File::options()
                .write(true)
                .access_mode(FILE_GENERIC_WRITE | DELETE)
                .share_mode(0)
                .create_new(true)
                .open(self.path.join(format!(".mimikit-{token}")))?;
            Ok(Temp {
                file,
                dir: self,
                published: false,
            })
        }
    }

    pub(in super::super) struct Temp<'a> {
        pub(in super::super) file: File,
        dir: &'a Directory,
        published: bool,
    }

    impl Temp<'_> {
        pub(in super::super) fn publish(mut self, name: &str) -> io::Result<()> {
            let path: Vec<u16> = self.dir.path.join(name).as_os_str().encode_wide().collect();
            let bytes = size_of_val(path.as_slice());
            let len = size_of::<FILE_RENAME_INFO>() + bytes;
            let mut buf = vec![0usize; len.div_ceil(size_of::<usize>())];
            let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFO>();
            // SAFETY: pointer-aligned, zeroed header (ReplaceIfExists = false,
            // RootDirectory = null) followed by room for the whole UTF-16 path.
            // The open handle and buffer both outlive the synchronous call.
            let ok = unsafe {
                (*info).FileNameLength = bytes as u32;
                std::ptr::copy_nonoverlapping(path.as_ptr(), (&raw mut (*info).FileName).cast(), path.len());
                SetFileInformationByHandle(self.file.as_raw_handle(), FileRenameInfo, info.cast(), len as u32)
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            self.published = true;
            Ok(())
        }
    }

    impl Drop for Temp<'_> {
        fn drop(&mut self) {
            if !self.published {
                let info = FILE_DISPOSITION_INFO { DeleteFile: true };
                // SAFETY: mark only this owned, still-open file for deletion.
                unsafe {
                    SetFileInformationByHandle(
                        self.file.as_raw_handle(),
                        FileDispositionInfo,
                        (&raw const info).cast(),
                        size_of_val(&info) as u32,
                    );
                }
            }
        }
    }
}
