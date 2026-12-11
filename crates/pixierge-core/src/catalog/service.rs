//! The six command handlers, matching the approved PX-02 contracts.
//!
//! This module is engine-side on purpose: the private diagnostic harness and
//! the future host both call these functions. It knows nothing about Tauri and
//! is exercised directly by the contract tests.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

use super::error::CatalogError;
use super::payload::{
    Capabilities, CatalogStatus, EnsureSource, ListFolders, ListItems, RebuildOutcome, SourceState,
};
use super::probe::{self, Probe};
use super::repo::{self, DEFAULT_FOLDER_LIMIT, DEFAULT_ITEM_LIMIT, MAX_CURSOR_LEN, MAX_LIMIT};
use super::store::{CatalogStore, StoreState};

struct Inner {
    document_token: String,
    store: CatalogStore,
}

/// One catalog service per process. Commands serialize on the mutex; reads
/// never wait on the native picker.
pub struct CatalogService {
    inner: Mutex<Inner>,
}

impl CatalogService {
    pub fn open(store_path: impl Into<PathBuf>) -> Self {
        Self::open_with_token(store_path, super::new_id())
    }

    /// Open with a host-issued document token. The token is the credential the
    /// host hands the current document; every request must present it.
    pub fn open_with_token(
        store_path: impl Into<PathBuf>,
        document_token: impl Into<String>,
    ) -> Self {
        Self {
            inner: Mutex::new(Inner {
                document_token: document_token.into(),
                store: CatalogStore::open(store_path),
            }),
        }
    }

    /// The token the host hands to the current document.
    pub fn document_token(&self) -> String {
        self.lock().document_token.clone()
    }

    /// Rotate on navigation; a stale page then rejects with `SOURCE_EXPIRED`.
    pub fn rotate_document_token(&self) -> String {
        let mut inner = self.lock();
        inner.document_token = super::new_id();
        inner.document_token.clone()
    }

    pub fn store_path(&self) -> PathBuf {
        self.lock().store.path().to_owned()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn check_token(&self, inner: &Inner, request: &Value) -> Result<(), CatalogError> {
        match request.get("documentToken") {
            // A missing token cannot belong to the current document.
            None | Some(Value::Null) => Err(CatalogError::SourceExpired),
            Some(Value::String(token)) => {
                if !is_document_token(token) {
                    return Err(CatalogError::InvalidRequest);
                }
                if token != &inner.document_token {
                    return Err(CatalogError::SourceExpired);
                }
                Ok(())
            }
            Some(_) => Err(CatalogError::InvalidRequest),
        }
    }

    /// Reports store health and every registered root. Succeeds for every
    /// store state, including corrupt and unavailable.
    pub fn catalog_status(&self, request: &Value) -> Result<CatalogStatus, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let status = match inner.store.state() {
            StoreState::Ready { .. } => "ok",
            StoreState::Corrupt { .. } | StoreState::VersionUnsupported { .. } => {
                "recoveryRequired"
            }
            StoreState::Unavailable { .. } => "unavailable",
        };
        let rebuild_allowed = match inner.store.state() {
            StoreState::Ready { .. } => None,
            _ => Some(inner.store.rebuild_allowed()),
        };
        let store = inner.store.status();
        let roots = if matches!(inner.store.state(), StoreState::Ready { .. }) {
            repo::list_roots(inner.store.connection_mut()?)?
        } else {
            Vec::new()
        };
        Ok(CatalogStatus {
            status,
            store,
            capabilities: Capabilities::catalog(rebuild_allowed),
            roots,
        })
    }

    /// Register one top-level folder. Harness-only path in PX-02.
    pub fn ensure_source(&self, request: &Value) -> Result<EnsureSource, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let root_path = parse_root_path(request.get("rootPath"))?;
        let display_name = parse_display_name(request.get("displayName"))?;

        match probe::probe(&root_path) {
            Probe::Opened(probe) => {
                let display_name = display_name.unwrap_or_else(|| probe::folder_name(&root_path));
                let connection = inner.store.connection_mut()?;
                repo::register_source(connection, &probe, &display_name)
            }
            Probe::Denied | Probe::Missing | Probe::Symlinked => Err(CatalogError::AccessDenied),
        }
    }

    /// Bounded direct children of one folder; `parentId: null` lists the
    /// source's top-level folders.
    pub fn list_folders(&self, request: &Value) -> Result<ListFolders, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let source_id = parse_id(request.get("sourceId"))?;
        let parent_id = match request.get("parentId") {
            None | Some(Value::Null) => None,
            value => Some(parse_id(value)?),
        };
        let limit = parse_limit(request.get("limit"), DEFAULT_FOLDER_LIMIT)?;
        let cursor = parse_cursor(request.get("cursor"))?;

        let connection = inner.store.connection()?;
        repo::list_folders(
            connection,
            &source_id,
            parent_id.as_deref(),
            limit,
            cursor.as_deref(),
        )
    }

    /// One bounded page of items in a folder.
    pub fn list_items(&self, request: &Value) -> Result<ListItems, CatalogError> {
        let inner = self.lock();
        self.check_token(&inner, request)?;

        let folder_id = parse_id(request.get("folderId"))?;
        let limit = parse_limit(request.get("limit"), DEFAULT_ITEM_LIMIT)?;
        let cursor = parse_cursor(request.get("cursor"))?;

        let connection = inner.store.connection()?;
        repo::list_items(connection, &folder_id, limit, cursor.as_deref())
    }

    /// Probe one root and report availability, scan state and counts.
    pub fn source_state(&self, request: &Value) -> Result<SourceState, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        let source_id = parse_id(request.get("sourceId"))?;
        let connection = inner.store.connection_mut()?;
        repo::source_state(connection, &source_id)
    }

    /// Preserve a corrupt store and start a new empty one. Refused for a newer
    /// schema, and only valid with the explicit `confirm: "REBUILD"` string.
    pub fn rebuild_catalog(&self, request: &Value) -> Result<RebuildOutcome, CatalogError> {
        let mut inner = self.lock();
        self.check_token(&inner, request)?;

        match request.get("confirm") {
            Some(Value::String(confirm)) if confirm == "REBUILD" => {}
            _ => return Err(CatalogError::InvalidRequest),
        }

        let backup_file_name = inner.store.rebuild()?;
        Ok(RebuildOutcome {
            status: "rebuilt",
            backup_file_name,
            store: inner.store.status(),
            roots: Vec::new(),
        })
    }
}

fn is_document_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 128
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn parse_root_path(value: Option<&Value>) -> Result<String, CatalogError> {
    let Some(Value::String(raw)) = value else {
        return Err(CatalogError::InvalidRequest);
    };
    if raw.is_empty()
        || raw.len() > 1024
        || raw.contains('\0')
        || !raw.starts_with('/')
        || super::probe::canonical_root(raw).is_none()
    {
        return Err(CatalogError::InvalidRequest);
    }
    Ok(raw.clone())
}

fn parse_display_name(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            let scalars = trimmed.chars().count();
            if scalars == 0 || scalars > 255 || trimmed.chars().any(char::is_control) {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(trimmed.to_owned()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

fn parse_id(value: Option<&Value>) -> Result<String, CatalogError> {
    let Some(Value::String(raw)) = value else {
        return Err(CatalogError::InvalidRequest);
    };
    let parsed = uuid::Uuid::parse_str(raw).map_err(|_| CatalogError::InvalidRequest)?;
    if parsed.hyphenated().to_string() != raw.to_ascii_lowercase() {
        return Err(CatalogError::InvalidRequest);
    }
    Ok(parsed.to_string())
}

fn parse_limit(value: Option<&Value>, default: u32) -> Result<u32, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(default),
        Some(Value::Number(number)) => match number.as_u64() {
            Some(limit) if (1..=u64::from(MAX_LIMIT)).contains(&limit) => Ok(limit as u32),
            _ => Err(CatalogError::InvalidRequest),
        },
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

fn parse_cursor(value: Option<&Value>) -> Result<Option<String>, CatalogError> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(raw)) => {
            if raw.is_empty() || raw.len() > MAX_CURSOR_LEN || !raw.is_ascii() {
                return Err(CatalogError::InvalidRequest);
            }
            Ok(Some(raw.clone()))
        }
        Some(_) => Err(CatalogError::InvalidRequest),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_and_limits_are_validated() {
        assert!(is_document_token("d-7f3a9c"));
        assert!(!is_document_token(""));
        assert!(!is_document_token("with space"));
        assert!(parse_limit(Some(&Value::from(1)), 10).is_ok());
        assert!(parse_limit(Some(&Value::from(0)), 10).is_err());
        assert!(parse_limit(Some(&Value::from(501)), 10).is_err());
        assert!(parse_limit(Some(&Value::from(1.5)), 10).is_err());
        assert_eq!(parse_limit(None, 10).unwrap(), 10);
    }

    #[test]
    fn root_paths_must_be_plain_absolute_paths() {
        assert!(parse_root_path(Some(&Value::from("/Users/marc/Pictures"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("/"))).is_ok());
        // Repeated separators, dot segments and a trailing separator are
        // canonicalised before folding (owner amendment A-1).
        assert!(parse_root_path(Some(&Value::from("/a//b/./c"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("/trailing/"))).is_ok());
        assert!(parse_root_path(Some(&Value::from("relative"))).is_err());
    }
}
