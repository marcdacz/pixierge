//! Descriptor-relative access to files and directories beneath a selected
//! directory.
//!
//! Both primitives share the same guarantees: traversal starts at a descriptor
//! for the root, never from an absolute path; `O_NOFOLLOW_ANY` refuses a
//! symlink at any position; `O_RESOLVE_BENEATH` refuses an escape; a directory
//! is only entered when its device matches the root's; and every entry point
//! re-opens the root by name so a moved, replaced or revoked root expires
//! instead of serving stale bytes.

use std::ffi::{CStr, CString, OsStr, OsString};
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// Upper bound on entries returned by one [`DirHandle::next_batch`] call. A
/// caller that wants a smaller page asks for one; nothing larger is accepted,
/// so the buffer for a directory read is always bounded by
/// `MAX_DIR_BATCH * (NAME_MAX + 1)`.
pub const MAX_DIR_BATCH: usize = 512;

/// Largest file one [`ScopedSource::read_file`] call may request. The preview
/// contract's 32 MiB cap lives here so the engine's pre-check and the scoped
/// read cannot drift apart; a larger request is refused rather than truncated.
pub const MAX_FILE_READ_BYTES: usize = 32 * 1024 * 1024;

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

    /// Count the bytes of one regular file without returning them. The caller
    /// only needs a length, so the buffer is freed as soon as it is read.
    pub fn read_count(&self, components: &[String], max_bytes: usize) -> io::Result<usize> {
        if max_bytes == 0 || max_bytes > 65_536 {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        self.read_bounded(components, max_bytes)
            .map(|bytes| bytes.len())
    }

    /// Read one regular file's bytes. This is the preview read: identical
    /// guards to [`Self::read_count`], with the size cap and the returned bytes
    /// as the only deliberate differences. A file above `max_bytes` is refused
    /// before allocation, never truncated.
    pub fn read_file(&self, components: &[String], max_bytes: usize) -> io::Result<Vec<u8>> {
        if max_bytes == 0 || max_bytes > MAX_FILE_READ_BYTES {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        self.read_bounded(components, max_bytes)
    }

    /// The single bounded read path shared by the count and preview entry
    /// points: root identity re-checked, component-relative open beneath the
    /// root, regular-file validation, size cap before allocation, and the
    /// same metadata re-checked after the read.
    fn read_bounded(&self, components: &[String], max_bytes: usize) -> io::Result<Vec<u8>> {
        if components.is_empty()
            || max_bytes == 0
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
        Ok(bytes)
    }

    /// Re-check that the recorded root still exists at its path with the same
    /// device and inode. A moved, replaced or revoked root expires; a scan
    /// calls this once per committed batch so a run cannot report success for
    /// a root that disappeared mid-walk.
    pub fn revalidate(&self) -> io::Result<()> {
        let current = Self::open(&self.path)?;
        if current.device != self.device
            || current.inode != self.inode
            || self.root.metadata()?.ino() != self.inode
        {
            return Err(io::Error::from(io::ErrorKind::NotFound));
        }
        Ok(())
    }

    /// Open a directory beneath the root relative to the root descriptor.
    ///
    /// `components` is the `/`-separated relative path of the directory;
    /// empty means the root itself. Every component must be a plain name (no
    /// empty, `.`, `..`, separator or NUL), the resulting descriptor must be a
    /// directory on the root's device, and `O_NOFOLLOW_ANY` refuses a symlink
    /// at any position. The root itself is never addressed absolutely: it is
    /// re-opened by name only to prove it is still the recorded directory.
    pub fn open_dir(&self, components: &[String]) -> io::Result<DirHandle> {
        if components.iter().any(|part| !is_plain_component(part)) {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        self.revalidate()?;
        let relative = if components.is_empty() {
            CString::new(".").expect("dot is a valid path")
        } else {
            CString::new(components.join("/"))
                .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?
        };
        let flags = libc::O_RDONLY
            | libc::O_DIRECTORY
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | O_RESOLVE_BENEATH
            | O_NOFOLLOW_ANY;
        // SAFETY: the root descriptor and the NUL-terminated relative path are
        // valid, and the flags require no mode argument.
        let fd = unsafe { libc::openat(self.root.as_raw_fd(), relative.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        let file = unsafe { File::from_raw_fd(fd) };
        DirHandle::adopt(file, self.device)
    }
}

/// Whether an entry is a regular file, a directory, a symlink or something a
/// scan never touches (device node, FIFO, socket, or an unknown type).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Directory,
    Symlink,
    Other,
}

/// One directory entry, exactly as the directory read reported it. The name is
/// raw bytes; a caller that needs text decides what to do when it is not UTF-8.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirEntry {
    pub name: OsString,
    pub kind: EntryKind,
    /// Set when `readdir` reported `DT_UNKNOWN` and the fallback `fstatat`
    /// failed (for example the entry vanished between the two calls). The entry
    /// is still reported so the scanner can count it as a recoverable error
    /// instead of aborting the page.
    pub unstable: bool,
}

/// A bounded page of directory entries plus whether the directory is
/// exhausted. `finished` is reported by the same read that saw the end, so a
/// caller never needs an extra syscall to learn it.
#[derive(Debug)]
pub struct DirBatch {
    pub entries: Vec<DirEntry>,
    pub finished: bool,
}

/// The facts a scan persists for one entry, from `fstatat(..., AT_SYMLINK_NOFOLLOW)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EntryStat {
    pub kind: EntryKind,
    pub device: u64,
    pub inode: u64,
    pub byte_size: u64,
    pub modified_ns: i64,
    pub link_count: u64,
}

/// An open directory descriptor beneath a [`ScopedSource`]. Dropping it closes
/// the descriptor. Entries are streamed in bounded pages; nothing here can be
/// asked to return a whole directory at once.
pub struct DirHandle {
    dir: *mut libc::DIR,
    device: u64,
    inode: u64,
}

impl DirHandle {
    fn adopt(file: File, root_device: u64) -> io::Result<Self> {
        let metadata = file.metadata()?;
        if !metadata.is_dir() {
            return Err(io::Error::from_raw_os_error(libc::ENOTDIR));
        }
        if metadata.dev() != root_device {
            return Err(io::Error::from_raw_os_error(libc::EXDEV));
        }
        let fd = file.as_raw_fd();
        // SAFETY: fd is an open directory descriptor; fdopendir takes over
        // ownership on success and `file` is forgotten only then.
        let dir = unsafe { libc::fdopendir(fd) };
        if dir.is_null() {
            return Err(io::Error::last_os_error());
        }
        std::mem::forget(file);
        Ok(Self {
            dir,
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }

    /// Device of the directory itself.
    pub fn device(&self) -> u64 {
        self.device
    }

    /// Inode of the directory itself; `(device, inode)` is its identity.
    pub fn identity(&self) -> (u64, u64) {
        (self.device, self.inode)
    }

    /// Read at most `max_entries` entries. `max_entries` must be in
    /// `1..=MAX_DIR_BATCH`, which is what bounds the buffer this call can
    /// allocate.
    pub fn next_batch(&mut self, max_entries: usize) -> io::Result<DirBatch> {
        // Production assembly and the vanished-entry test share this one
        // implementation; only the classifier result is injectable.
        self.next_batch_with(max_entries, entry_kind)
    }

    /// The single page-assembly loop. `classify` is `entry_kind` in production;
    /// tests substitute it to force the DT_UNKNOWN fallback result without
    /// depending on the filesystem to report DT_UNKNOWN.
    fn next_batch_with<F>(&mut self, max_entries: usize, classify: F) -> io::Result<DirBatch>
    where
        F: Fn(u8, *mut libc::DIR, &[u8]) -> io::Result<Option<EntryKind>>,
    {
        if max_entries == 0 || max_entries > MAX_DIR_BATCH {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let mut entries = Vec::with_capacity(max_entries.min(64));
        while entries.len() < max_entries {
            set_errno_zero();
            // SAFETY: self.dir is a live descriptor returned by fdopendir.
            let raw = unsafe { libc::readdir(self.dir) };
            if raw.is_null() {
                let code = current_errno();
                if code == 0 {
                    return Ok(DirBatch {
                        entries,
                        finished: true,
                    });
                }
                return Err(io::Error::from_raw_os_error(code));
            }
            // SAFETY: readdir returned a valid dirent for the duration of the
            // next call; the name is NUL-terminated inside d_name.
            let name = unsafe { CStr::from_ptr((*raw).d_name.as_ptr()) };
            let bytes = name.to_bytes();
            if bytes == b"." || bytes == b".." {
                continue;
            }
            let kind = classify(unsafe { (*raw).d_type }, self.dir, bytes)?;
            let (kind, unstable) = match kind {
                Some(kind) => (kind, false),
                // The type could not be resolved and the entry is gone or
                // unreadable: report it without aborting the directory page.
                None => (EntryKind::Other, true),
            };
            entries.push(DirEntry {
                name: OsStr::from_bytes(bytes).to_os_string(),
                kind,
                unstable,
            });
        }
        Ok(DirBatch {
            entries,
            finished: false,
        })
    }

    /// `fstatat` one entry without following a symlink. The name must be a
    /// single component.
    pub fn stat(&self, name: &OsStr) -> io::Result<EntryStat> {
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        if name.as_bytes().is_empty() || name.as_bytes().contains(&b'/') {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        // SAFETY: the directory descriptor is live, the name is a single
        // component, and AT_SYMLINK_NOFOLLOW never resolves a link.
        let result = unsafe {
            libc::fstatat(
                libc::dirfd(self.dir),
                name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(EntryStat {
            kind: kind_from_mode(stat.st_mode),
            device: u64::try_from(stat.st_dev).unwrap_or(u64::MAX),
            inode: stat.st_ino,
            byte_size: stat.st_size.max(0) as u64,
            modified_ns: i64::try_from(stat.st_mtime)
                .unwrap_or(i64::MAX)
                .saturating_mul(1_000_000_000)
                .saturating_add(stat.st_mtime_nsec as i64),
            link_count: u64::from(stat.st_nlink),
        })
    }

    /// Open one child directory relative to this descriptor. The child must be
    /// a real directory on the same device; `O_NOFOLLOW_ANY` refuses a symlink
    /// that appeared between the read and the open, so a swap cannot widen the
    /// scan.
    pub fn open_subdir(&self, name: &OsStr) -> io::Result<DirHandle> {
        let name = CString::new(name.as_bytes())
            .map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
        if name.as_bytes().is_empty()
            || name.as_bytes().contains(&b'/')
            || name.as_bytes() == b"."
            || name.as_bytes() == b".."
        {
            return Err(io::Error::from(io::ErrorKind::InvalidInput));
        }
        let flags = libc::O_RDONLY
            | libc::O_DIRECTORY
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | O_RESOLVE_BENEATH
            | O_NOFOLLOW_ANY;
        // SAFETY: the directory descriptor and NUL-terminated single component
        // are valid; the flags require no mode.
        let fd = unsafe { libc::openat(libc::dirfd(self.dir), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new owned descriptor.
        let file = unsafe { File::from_raw_fd(fd) };
        DirHandle::adopt(file, self.device)
    }
}

impl Drop for DirHandle {
    fn drop(&mut self) {
        if !self.dir.is_null() {
            // SAFETY: self.dir was returned by fdopendir and is closed once.
            unsafe {
                libc::closedir(self.dir);
            }
            self.dir = std::ptr::null_mut();
        }
    }
}

fn is_plain_component(part: &str) -> bool {
    !part.is_empty() && part != "." && part != ".." && !part.contains('/') && !part.contains('\0')
}

/// Resolve the type of one entry. `Ok(None)` means the directory read could
/// not say (DT_UNKNOWN) and the fallback stat also failed: the caller reports
/// the entry as unstable instead of aborting the page.
fn entry_kind(raw: u8, dir: *mut libc::DIR, name: &[u8]) -> io::Result<Option<EntryKind>> {
    let kind = match raw {
        libc::DT_REG => Some(EntryKind::File),
        libc::DT_DIR => Some(EntryKind::Directory),
        libc::DT_LNK => Some(EntryKind::Symlink),
        libc::DT_UNKNOWN => None,
        _ => Some(EntryKind::Other),
    };
    if let Some(kind) = kind {
        return Ok(Some(kind));
    }
    // Some file systems report DT_UNKNOWN; ask the descriptor rather than
    // guessing, still without following a link.
    let name = CString::new(name).map_err(|_| io::Error::from(io::ErrorKind::InvalidInput))?;
    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    // SAFETY: as in `DirHandle::stat`.
    let result = unsafe {
        libc::fstatat(
            libc::dirfd(dir),
            name.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    };
    if result != 0 {
        let error = io::Error::last_os_error();
        return match error.kind() {
            io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied => Ok(None),
            _ => Err(error),
        };
    }
    Ok(Some(kind_from_mode(stat.st_mode)))
}

fn kind_from_mode(mode: libc::mode_t) -> EntryKind {
    match mode & libc::S_IFMT {
        libc::S_IFREG => EntryKind::File,
        libc::S_IFDIR => EntryKind::Directory,
        libc::S_IFLNK => EntryKind::Symlink,
        _ => EntryKind::Other,
    }
}

fn set_errno_zero() {
    // SAFETY: the macOS errno accessor returns a pointer to this thread's
    // errno cell, which is always valid.
    unsafe {
        *libc::__error() = 0;
    }
}

fn current_errno() -> i32 {
    // SAFETY: as in `set_errno_zero`.
    unsafe { *libc::__error() }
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
    fn read_count_with_symlink_swap_race_never_reads_external_file() {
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
    fn validate_file_with_unexpected_device_rejects_regular_file() {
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
    fn read_count_crossing_into_devfs_is_rejected() {
        let source = ScopedSource::open(Path::new("/")).unwrap();
        let device = std::fs::metadata("/dev/null").unwrap();
        assert_ne!(source.device, device.dev());
        assert!(source
            .read_count(&["dev".into(), "null".into()], 16)
            .is_err());
    }

    #[test]
    fn open_with_overlapping_roots_remains_independently_scoped() {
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
    fn read_count_after_root_revocation_and_ancestor_replacement_is_rejected() {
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
    fn open_directory_without_search_permission_is_rejected() {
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
    fn read_count_with_moved_or_replaced_root_expires() {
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
    fn entry_kind_for_vanished_unknown_entry_returns_none() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-unknown-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("file"), b"x").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        let dir = source.open_dir(&[]).unwrap();
        // DT_UNKNOWN plus a name that no longer resolves: the page reports the
        // entry as unstable instead of failing the whole directory read.
        let missing = entry_kind(libc::DT_UNKNOWN, dir.dir, b"gone-entry").unwrap();
        assert_eq!(missing, None);
        let resolved = entry_kind(libc::DT_UNKNOWN, dir.dir, b"file").unwrap();
        assert_eq!(resolved, Some(EntryKind::File));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn next_batch_with_vanished_entry_reports_unstable_and_continues() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-assembly-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("a.jpg"), b"x").unwrap();
        std::fs::write(root.join("b.jpg"), b"y").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        let mut dir = source.open_dir(&[]).unwrap();
        // Drive the production assembly loop with the real `entry_kind`, except
        // that the fallback lookup for `a.jpg` reports "vanished". The page must
        // keep the entry as unstable, keep the following entry, and finish.
        let batch = dir
            .next_batch_with(10, |raw, handle, name| {
                if name == b"a.jpg" {
                    Ok(None)
                } else {
                    entry_kind(raw, handle, name)
                }
            })
            .unwrap();
        assert!(batch.finished);
        assert_eq!(batch.entries.len(), 2, "the page continues past the gap");
        let gone = batch
            .entries
            .iter()
            .find(|entry| entry.name == "a.jpg")
            .expect("the vanished entry is reported");
        assert!(gone.unstable);
        assert_eq!(gone.kind, EntryKind::Other);
        let kept = batch
            .entries
            .iter()
            .find(|entry| entry.name == "b.jpg")
            .expect("the following entry is kept");
        assert!(!kept.unstable);
        assert_eq!(kept.kind, EntryKind::File);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn next_batch_streams_directory_pages_within_bounds() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-enum-{}", std::process::id()));
        std::fs::create_dir_all(root.join("child")).unwrap();
        for index in 0..300 {
            std::fs::write(root.join(format!("file-{index:03}")), b"x").unwrap();
        }
        let source = ScopedSource::open(&root).unwrap();
        let mut dir = source.open_dir(&[]).unwrap();
        assert!(dir.next_batch(0).is_err(), "a zero-page is refused");
        assert!(
            dir.next_batch(MAX_DIR_BATCH + 1).is_err(),
            "a page above the bound is refused, so the buffer stays bounded"
        );

        let mut seen = 0;
        let mut pages = 0;
        loop {
            let page = dir.next_batch(64).unwrap();
            assert!(page.entries.len() <= 64, "one page is bounded");
            seen += page.entries.len();
            pages += 1;
            if page.finished {
                break;
            }
        }
        assert_eq!(seen, 301, "every entry is seen exactly once");
        assert!(
            pages >= 5,
            "the directory is streamed, not returned at once"
        );

        // A child is opened relative to this descriptor, never by absolute
        // path, and an escape or a symlink-looking component is refused.
        let child = dir.open_subdir(OsStr::new("child")).unwrap();
        assert!(dir.open_subdir(OsStr::new("..")).is_err());
        assert!(dir.open_subdir(OsStr::new(".")).is_err());
        assert!(dir.open_subdir(OsStr::new("a/b")).is_err());
        assert!(child.device() == source.device());
        assert!(source.open_dir(&["..".to_owned()]).is_err());
        assert!(source.open_dir(&["".to_owned()]).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn next_batch_with_symlinks_reports_them_without_opening() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-enum-link-{}", std::process::id()));
        let outside = root.join("outside");
        let inside = root.join("inside");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&inside).unwrap();
        std::fs::write(outside.join("secret.jpg"), b"secret").unwrap();
        symlink(outside.join("secret.jpg"), inside.join("link.jpg")).unwrap();
        symlink(&outside, inside.join("linkdir")).unwrap();
        symlink(&inside, inside.join("loop")).unwrap();

        let source = ScopedSource::open(&inside).unwrap();
        let mut dir = source.open_dir(&[]).unwrap();
        let mut kinds: Vec<(String, EntryKind)> = Vec::new();
        loop {
            let page = dir.next_batch(32).unwrap();
            for entry in &page.entries {
                kinds.push((entry.name.to_str().unwrap().to_owned(), entry.kind));
            }
            if page.finished {
                break;
            }
        }
        kinds.sort_by(|left, right| left.0.cmp(&right.0));
        assert_eq!(
            kinds,
            vec![
                ("link.jpg".to_owned(), EntryKind::Symlink),
                ("linkdir".to_owned(), EntryKind::Symlink),
                ("loop".to_owned(), EntryKind::Symlink),
            ]
        );
        let stat = dir.stat(OsStr::new("link.jpg")).unwrap();
        assert_eq!(stat.kind, EntryKind::Symlink, "stat never follows the link");
        assert!(
            dir.open_subdir(OsStr::new("linkdir")).is_err(),
            "a symlinked directory is never entered"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn open_dir_on_another_device_is_refused() {
        let source = ScopedSource::open(Path::new("/")).unwrap();
        let result = source.open_dir(&["dev".to_owned()]);
        match result {
            Err(error) => assert_eq!(
                error.raw_os_error(),
                Some(libc::EXDEV),
                "a mount point is not entered: {error}"
            ),
            Ok(_) => panic!("devfs must not be treated as part of the source"),
        }
    }

    #[test]
    fn revalidate_with_replaced_root_expires() {
        let parent = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-revalidate-{}", std::process::id()));
        let root = parent.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let source = ScopedSource::open(&root).unwrap();
        assert!(source.revalidate().is_ok());
        std::fs::rename(&root, parent.join("moved")).unwrap();
        std::fs::create_dir(&root).unwrap();
        assert!(
            source.revalidate().is_err(),
            "the same path with a new inode is not the recorded root"
        );
        std::fs::remove_dir_all(parent).unwrap();
    }

    #[test]
    fn read_file_within_preview_cap_returns_file_bytes() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-read-file-{}", std::process::id()));
        std::fs::create_dir_all(root.join("nested")).unwrap();
        std::fs::write(root.join("nested").join("image"), b"preview-bytes").unwrap();
        let source = ScopedSource::open(&root).unwrap();

        let bytes = source
            .read_file(&["nested".to_owned(), "image".to_owned()], 1024)
            .unwrap();
        assert_eq!(bytes, b"preview-bytes");
        // The count path and the file path agree on the same file.
        assert_eq!(
            source
                .read_count(&["nested".to_owned(), "image".to_owned()], 1024)
                .unwrap(),
            bytes.len()
        );

        // The preview cap is the only widening: a larger budget than the
        // constant is refused, a file above the requested budget is refused
        // before allocation, and a bigger file is never truncated to fit.
        assert!(source
            .read_file(
                &["nested".to_owned(), "image".to_owned()],
                MAX_FILE_READ_BYTES + 1
            )
            .is_err());
        assert!(source
            .read_file(&["nested".to_owned(), "image".to_owned()], 4)
            .is_err());
        assert!(source.read_file(&[], 1024).is_err());
        assert!(source
            .read_file(&["..".to_owned(), "image".to_owned()], 1024)
            .is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_file_with_symlinks_or_hard_links_is_refused() {
        let root = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("pixierge-read-file-guards-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("safe.jpg"), b"safe").unwrap();
        std::fs::write(root.join("outside.jpg"), b"outside").unwrap();
        let source = ScopedSource::open(&root).unwrap();
        assert_eq!(
            source.read_file(&["safe.jpg".to_owned()], 16).unwrap(),
            b"safe"
        );

        symlink(root.join("outside.jpg"), root.join("link.jpg")).unwrap();
        std::fs::hard_link(root.join("safe.jpg"), root.join("hard.jpg")).unwrap();
        assert!(source.read_file(&["link.jpg".to_owned()], 16).is_err());
        assert!(
            source.read_file(&["hard.jpg".to_owned()], 16).is_err(),
            "a hard link is refused exactly as the count read refuses it"
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_count_confines_reads_to_regular_unlinked_files() {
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
