//! Root validation against the real file system.
//!
//! Registration reuses [`ScopedSource`], so the same rules that govern reads
//! govern registration: absolute, a directory, not a symlink, searchable, and
//! a stable device/inode pair.
//!
//! Paths are canonicalised **lexically** first: repeated separators collapse,
//! `.` segments disappear and `..` resolves against earlier segments. That is
//! what makes two spellings of one directory a single source. Lexical `..` is
//! only meaningful when no component is a symlink, so every probe also compares
//! the lexical result with the OS-resolved path; a difference means the
//! spelling crossed a symlink (for example `Link/..`) and the root is rejected
//! rather than silently rewritten. `ScopedSource` still performs its own
//! `O_NOFOLLOW_ANY` check on the canonical path.

use std::path::Path;

use crate::scoped_source::ScopedSource;

use super::fold;

/// The facts a successful probe contributes to a `sources` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RootProbe {
    path: String,
    volume_id: i64,
    dir_ino: i64,
}

impl RootProbe {
    /// The canonical, absolute root path. This is the only spelling stored or
    /// folded, so aliases cannot create a second identity.
    pub fn path(&self) -> &str {
        &self.path
    }

    pub fn volume_id(&self) -> i64 {
        self.volume_id
    }

    pub fn dir_ino(&self) -> i64 {
        self.dir_ino
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    Opened(RootProbe),
    Missing,
    Denied,
    /// The spelling resolves through a symlink, or `..` would resolve against
    /// a symlink target. The root cannot be used safely because its stored
    /// identity would not match what was read.
    Symlinked,
}

/// Lexically normalise an absolute path without touching the file system.
///
/// `//tmp//Pictures/.` becomes `/tmp/Pictures`; `/tmp/Sub/../Pictures` becomes
/// `/tmp/Pictures`; `..` above the root stays at the root. Returns `None` for
/// a relative path, a NUL byte or an over-long path. Trailing separators are
/// stripped so `/tmp/Pictures/` and `/tmp/Pictures` are one root (owner
/// amendment A-1, which supersedes the plan's `INVALID_REQUEST` line).
pub fn canonical_root(path: &str) -> Option<String> {
    if path.is_empty() || path.len() > 1024 || path.contains('\0') || !path.starts_with('/') {
        return None;
    }
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    Some(if parts.is_empty() {
        "/".to_owned()
    } else {
        format!("/{}", parts.join("/"))
    })
}

/// Probe one root without writing anything.
pub fn probe(path: &str) -> Probe {
    let Some(canonical) = canonical_root(path) else {
        return Probe::Denied;
    };
    // The OS resolves the caller's spelling, including `..` after a symlink.
    // If that result is not the lexical result, the spelling crossed a
    // symlink and must not be accepted as the lexical parent.
    match std::fs::canonicalize(Path::new(path)) {
        Ok(resolved) => {
            if !same_path(&resolved, &canonical) {
                return Probe::Symlinked;
            }
        }
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => {
            return Probe::Symlinked;
        }
        Err(_) => {
            // The caller's spelling does not resolve. Classify it with the
            // same rules as a real open; never fall back to the lexical path.
            return match ScopedSource::open(Path::new(path)) {
                Ok(_) => Probe::Denied,
                Err(error) => classify_error(error),
            };
        }
    }
    match ScopedSource::open(Path::new(&canonical)) {
        Ok(source) => Probe::Opened(RootProbe {
            path: canonical,
            volume_id: source.device() as i64,
            dir_ino: source.inode() as i64,
        }),
        Err(error) => classify_error(error),
    }
}

/// Compare folded forms so NFC/NFD or case differences from the volume do not
/// look like symlink resolution. A structural difference still does.
fn same_path(resolved: &Path, canonical: &str) -> bool {
    resolved
        .to_str()
        .is_some_and(|resolved| fold::fold(resolved) == fold::fold(canonical))
}

fn classify_error(error: std::io::Error) -> Probe {
    if error.kind() == std::io::ErrorKind::PermissionDenied {
        Probe::Denied
    } else {
        Probe::Missing
    }
}

/// The availability value for a probe against a recorded identity.
///
/// A directory that now occupies the path with a different device/inode is the
/// recorded root replaced (D-3): its stored rows are not current, so it is
/// reported as `missing` here and `rootIdentity: "replaced"` by
/// `ensure_source`. A root whose spelling now crosses a symlink is also
/// reported `missing`: the recorded directory is no longer reachable at that
/// path as itself.
pub fn availability(path: &str, volume_id: i64, dir_ino: i64) -> &'static str {
    match probe(path) {
        Probe::Opened(probe) if probe.volume_id == volume_id && probe.dir_ino == dir_ino => {
            "available"
        }
        Probe::Opened(_) | Probe::Missing | Probe::Symlinked => "missing",
        Probe::Denied => "denied",
    }
}

/// The last path component, used for the root folder name and as the default
/// display name. `/` has no component, so it falls back to a stable label.
pub fn folder_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("Library")
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_canonicalises_aliases_without_resolving_symlinks() {
        assert_eq!(
            canonical_root("/tmp//Pictures").as_deref(),
            Some("/tmp/Pictures")
        );
        assert_eq!(
            canonical_root("/tmp/Pictures/.").as_deref(),
            Some("/tmp/Pictures")
        );
        assert_eq!(
            canonical_root("/tmp/Sub/../Pictures").as_deref(),
            Some("/tmp/Pictures")
        );
        assert_eq!(canonical_root("/../tmp").as_deref(), Some("/tmp"));
        assert_eq!(canonical_root("/").as_deref(), Some("/"));
        assert_eq!(canonical_root("relative/path"), None);
        assert_eq!(canonical_root("/tmp/\0bad"), None);
        // Owner amendment A-1: a trailing separator is the same root.
        assert_eq!(
            canonical_root("/tmp/Pictures/").as_deref(),
            Some("/tmp/Pictures")
        );
        assert_eq!(
            canonical_root("/tmp//Pictures/./").as_deref(),
            Some("/tmp/Pictures")
        );
        assert_eq!(
            canonical_root("/tmp/Pictures///").as_deref(),
            Some("/tmp/Pictures")
        );
    }
}
