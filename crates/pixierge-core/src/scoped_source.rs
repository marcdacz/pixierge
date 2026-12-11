//! Descriptor-relative access to files beneath a selected directory.

use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

const O_RESOLVE_BENEATH: libc::c_int = 0x1000;
const O_UNIQUE: libc::c_int = 0x2000;
const O_NOFOLLOW_ANY: libc::c_int = 0x2000_0000;

pub struct ScopedSource {
    root: File,
    device: u64,
    inode: u64,
    path: PathBuf,
}

impl ScopedSource {
    pub fn open(path: &Path) -> io::Result<Self> {
        if !path.is_absolute() {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let original = std::fs::symlink_metadata(path)?;
        if !original.is_dir() || original.file_type().is_symlink() {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        let path_buf = path.to_owned();
        let path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC | O_NOFOLLOW_ANY;
        // SAFETY: path is a valid NUL-terminated string and flags require no mode.
        let fd = unsafe { libc::open(path.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: open returned a new owned descriptor.
        let root = unsafe { File::from_raw_fd(fd) };
        let metadata = root.metadata()?;
        let dot = c".";
        // SAFETY: root and dot are valid, and faccessat only inspects access.
        if unsafe {
            libc::faccessat(
                root.as_raw_fd(),
                dot.as_ptr(),
                libc::R_OK | libc::X_OK,
                libc::AT_EACCESS,
            )
        } != 0
        {
            return Err(io::Error::last_os_error());
        }
        if metadata.dev() != original.dev() || metadata.ino() != original.ino() {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        Ok(Self {
            root,
            device: metadata.dev(),
            inode: metadata.ino(),
            path: path_buf,
        })
    }

    /// Device recorded when the root was opened.
    pub fn device(&self) -> u64 {
        self.device
    }

    /// Inode recorded when the root was opened.
    pub fn inode(&self) -> u64 {
        self.inode
    }

    pub fn read_count(&self, components: &[String], max_bytes: usize) -> io::Result<usize> {
        if components.is_empty()
            || max_bytes == 0
            || max_bytes > 65_536
            || components.iter().any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || part.contains('/')
                    || part.contains('\0')
            })
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        // Reacquire the root by name so a moved or replaced directory expires.
        let current = Self::open(&self.path)?;
        if current.device != self.device
            || current.inode != self.inode
            || self.root.metadata()?.ino() != self.inode
        {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        let path = CString::new(components.join("/"))
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | O_RESOLVE_BENEATH
            | O_NOFOLLOW_ANY
            | O_UNIQUE;
        // SAFETY: the root descriptor and NUL-terminated path are valid.
        let fd = unsafe { libc::openat(current.root.as_raw_fd(), path.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        let mut file = unsafe { File::from_raw_fd(fd) };
        let before = file.metadata()?;
        validate_file(&before, self.device)?;
        if before.len() > max_bytes as u64 {
            return Err(io::Error::from(io::ErrorKind::FileTooLarge));
        }
        let mut bytes = vec![0; before.len() as usize];
        file.read_exact(&mut bytes)?;
        let after = file.metadata()?;
        if before.len() != after.len()
            || before.mtime() != after.mtime()
            || before.mtime_nsec() != after.mtime_nsec()
            || before.ctime() != after.ctime()
            || before.ctime_nsec() != after.ctime_nsec()
            || before.nlink() != after.nlink()
        {
            return Err(io::Error::other("file changed during read"));
        }
        Ok(bytes.len())
    }
}

fn validate_file(metadata: &std::fs::Metadata, device: u64) -> io::Result<()> {
    if !metadata.is_file() || metadata.dev() != device || metadata.nlink() != 1 {
        return Err(io::Error::from_raw_os_error(107));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn symlink_swaps_never_read_the_external_file() {
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-swap-{}", std::process::id()));
        let root = parent.join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(parent.join("outside"), b"external").unwrap();
        std::fs::write(root.join("item"), b"safe").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        let thread_root = root.clone();
        let outside = parent.join("outside");
        let swapper = std::thread::spawn(move || {
            for _ in 0..100 {
                let temporary = thread_root.join("next");
                symlink(&outside, &temporary).unwrap();
                std::fs::rename(&temporary, thread_root.join("item")).unwrap();
                std::fs::write(&temporary, b"safe").unwrap();
                std::fs::rename(&temporary, thread_root.join("item")).unwrap();
            }
        });
        for _ in 0..200 {
            if let Ok(count) = source.read_count(&["item".into()], 16) {
                assert_eq!(count, 4);
            }
        }
        swapper.join().unwrap();
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn rejects_regular_file_on_unexpected_device() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-device-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("file"), b"data").unwrap();
        let metadata = std::fs::metadata(root.join("file")).unwrap();
        let result = validate_file(&metadata, metadata.dev() ^ 1);
        std::fs::remove_dir_all(root).unwrap();
        assert!(result.is_err());
    }

    #[test]
    fn rejects_device_crossing_into_devfs() {
        let source = ScopedSource::open(Path::new("/")).unwrap();
        let device = std::fs::metadata("/dev/null").unwrap();
        assert_ne!(source.device, device.dev());
        assert!(source
            .read_count(&["dev".into(), "null".into()], 16)
            .is_err());
    }

    #[test]
    fn overlapping_roots_remain_independently_scoped() {
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-overlap-{}", std::process::id()));
        let nested = parent.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(parent.join("outer"), b"out").unwrap();
        std::fs::write(nested.join("inner"), b"in").unwrap();
        let outer = ScopedSource::open(&parent).unwrap();
        let inner = ScopedSource::open(&nested).unwrap();
        assert_eq!(
            outer
                .read_count(&["nested".into(), "inner".into()], 3)
                .unwrap(),
            2
        );
        assert_eq!(inner.read_count(&["inner".into()], 3).unwrap(), 2);
        assert!(inner.read_count(&["..".into(), "outer".into()], 3).is_err());
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn replaced_ancestor_and_revoked_root_are_rejected() {
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-ancestor-{}", std::process::id()));
        let ancestor = parent.join("ancestor");
        let root = ancestor.join("root");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("file"), b"data").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o000)).unwrap();
        assert!(source.read_count(&["file".into()], 4).is_err());
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::rename(&ancestor, parent.join("moved")).unwrap();
        symlink(parent.join("moved"), &ancestor).unwrap();
        assert!(source.read_count(&["file".into()], 4).is_err());
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn directory_without_search_permission_is_rejected() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-denied-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o400)).unwrap();
        let result = ScopedSource::open(&root);
        std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::remove_dir(root).unwrap();
        assert!(matches!(result, Err(error) if error.kind() == io::ErrorKind::PermissionDenied));
    }

    #[test]
    fn moved_or_replaced_root_expires() {
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-root-{}", std::process::id()));
        let root = parent.join("root");
        let moved = parent.join("moved");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("safe"), b"test").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        std::fs::rename(&root, &moved).unwrap();
        assert!(source.read_count(&["safe".into()], 4).is_err());
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("safe"), b"test").unwrap();
        assert!(source.read_count(&["safe".into()], 4).is_err());
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn confines_reads_to_regular_unlinked_files() {
        let root = std::env::temp_dir().join(format!("pixierge-scope-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("image"), b"test").unwrap();
        std::fs::hard_link(root.join("image"), root.join("hardlink")).unwrap();
        std::fs::write(root.join("safe"), b"test").unwrap();
        symlink("safe", root.join("link")).unwrap();
        let fifo_path = CString::new(root.join("fifo").as_os_str().as_bytes()).unwrap();
        // SAFETY: fifo_path is a valid NUL-terminated path in the synthetic fixture.
        assert_eq!(unsafe { libc::mkfifo(fifo_path.as_ptr(), 0o600) }, 0);

        let source = ScopedSource::open(&root.canonicalize().unwrap()).unwrap();
        assert_eq!(source.read_count(&["safe".into()], 4).unwrap(), 4);
        assert!(source.read_count(&["..".into(), "safe".into()], 4).is_err());
        assert!(source.read_count(&["link".into()], 4).is_err());
        assert!(source.read_count(&["hardlink".into()], 4).is_err());
        assert!(source.read_count(&["fifo".into()], 4).is_err());
        assert!(source.read_count(&["safe".into()], 3).is_err());
        assert!(source.read_count(&["safe".into()], 0).is_err());
        assert!(ScopedSource::open(&root.join("link")).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
