//! Success payloads for the six commands. Every identifier is a UUIDv7 string;
//! no integer row id, `File`, blob URL or on-disk item path crosses this layer.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoreStatus {
    pub state: &'static str,
    pub schema_version: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl StoreStatus {
    pub fn ready(schema_version: i64) -> Self {
        Self {
            state: "ready",
            schema_version: Some(schema_version),
            detail: None,
        }
    }

    pub fn corrupt(detail: impl Into<String>) -> Self {
        Self {
            state: "corrupt",
            schema_version: None,
            detail: Some(detail.into()),
        }
    }

    pub fn unavailable(detail: impl Into<String>) -> Self {
        Self {
            state: "unavailable",
            schema_version: None,
            detail: Some(detail.into()),
        }
    }

    pub fn version_unsupported() -> Self {
        Self {
            state: "versionUnsupported",
            schema_version: None,
            detail: Some(crate::catalog::error::STORE_VERSION_UNSUPPORTED_MESSAGE.to_owned()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub file_actions: bool,
    pub multiple_roots: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rebuild_allowed: Option<bool>,
}

impl Capabilities {
    pub fn catalog(rebuild_allowed: Option<bool>) -> Self {
        Self {
            file_actions: false,
            multiple_roots: true,
            rebuild_allowed,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastScanSummary {
    pub id: String,
    pub state: String,
    pub finished_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LastScanRef {
    pub id: String,
    pub state: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RootSummary {
    pub source_id: String,
    pub display_name: String,
    pub root_folder_id: String,
    pub availability: String,
    pub scan_state: String,
    pub revision: i64,
    pub folder_count: i64,
    pub item_count: i64,
    pub last_scan: Option<LastScanSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogStatus {
    pub status: &'static str,
    pub store: StoreStatus,
    pub capabilities: Capabilities,
    pub roots: Vec<RootSummary>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    pub id: String,
    pub display_name: String,
    pub root_folder_id: String,
    pub availability: String,
    pub scan_state: String,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnsureSource {
    pub status: &'static str,
    pub created: bool,
    pub root_identity: &'static str,
    pub source: SourceView,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderSummary {
    pub id: String,
    pub parent_id: Option<String>,
    pub name: String,
    pub relative_path: String,
    pub depth: i64,
    pub child_folder_count: i64,
    pub item_count: i64,
    pub descendant_item_count: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListFolders {
    pub folders: Vec<FolderSummary>,
    pub next_cursor: Option<String>,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemSummary {
    pub id: String,
    pub folder_id: String,
    pub name: String,
    pub extension: String,
    pub byte_size: i64,
    pub modified_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListItems {
    pub items: Vec<ItemSummary>,
    pub next_cursor: Option<String>,
    pub total_items: i64,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceState {
    pub source_id: String,
    pub availability: String,
    pub scan_state: String,
    pub checked_at: String,
    pub item_count: i64,
    pub last_scan: Option<LastScanRef>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RebuildOutcome {
    pub status: &'static str,
    pub backup_file_name: String,
    pub store: StoreStatus,
    pub roots: Vec<RootSummary>,
}
