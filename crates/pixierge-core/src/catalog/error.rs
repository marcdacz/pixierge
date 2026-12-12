//! The typed error catalogue shared by the store, repository and command layer.
//!
//! Every rejection carries exactly `code`, `message` and `retryable`.
//! `SOURCE_OVERLAPS` is the single additive exception: it also carries a
//! `conflict` object naming the registered root that already covers the folder.
//! `SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION` adds a one-use `replacementToken`
//! that names the exact directory the caller is being asked to adopt.

use serde::Serialize;

pub const INVALID_REQUEST_MESSAGE: &str = "The request is invalid.";
pub const SOURCE_NOT_FOUND_MESSAGE: &str = "This library entry no longer exists.";
pub const SOURCE_EXPIRED_MESSAGE: &str = "Choose this folder again.";
pub const STALE_CURSOR_MESSAGE: &str = "This list changed. Reload it.";
pub const STORE_UNAVAILABLE_MESSAGE: &str = "The library store cannot be opened. Try again.";
pub const STORE_CORRUPT_MESSAGE: &str =
    "The library store is damaged. Keep a copy and start a new library.";
pub const STORE_VERSION_UNSUPPORTED_MESSAGE: &str =
    "This library was created by a newer Pixierge. Update Pixierge.";
pub const ACCESS_DENIED_MESSAGE: &str =
    "This folder cannot be accessed. Check permissions and try again.";
pub const SOURCE_UNAVAILABLE_MESSAGE: &str = "This folder is no longer available. Choose it again.";
pub const ITEM_NOT_FOUND_MESSAGE: &str = "This image is no longer in the library.";
pub const PREVIEW_UNSUPPORTED_MESSAGE: &str = "This format has no preview yet.";
pub const PREVIEW_TOO_LARGE_MESSAGE: &str = "This file is too large to preview.";
pub const SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION_MESSAGE: &str =
    "A different folder is at this location.";

/// Which direction the rejected root overlaps the registered one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverlapRelation {
    /// The new root contains the registered root.
    Contains,
    /// The new root is contained by the registered root.
    ContainedBy,
}

impl OverlapRelation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Contains => "contains",
            Self::ContainedBy => "contained_by",
        }
    }
}

/// Additive machine-readable detail for `SOURCE_OVERLAPS` only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub source_id: String,
    pub display_name: String,
    pub relation: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ErrorEnvelope {
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conflict: Option<Conflict>,
    /// Present only on `SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION`: an opaque,
    /// single-use token the caller echoes back to adopt the exact directory it
    /// just proved is at the registered path.
    #[serde(rename = "replacementToken", skip_serializing_if = "Option::is_none")]
    pub replacement_token: Option<String>,
}

/// A contract-level failure. Store states are represented by three distinct
/// codes so callers can tell "damaged" (rebuild allowed), "newer" (refused)
/// and "cannot open" (retry) apart.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CatalogError {
    InvalidRequest,
    SourceNotFound,
    SourceExpired,
    StaleCursor,
    SourceOverlaps {
        source_id: String,
        display_name: String,
        relation: OverlapRelation,
    },
    StoreUnavailable {
        detail: String,
    },
    StoreCorrupt {
        detail: String,
    },
    StoreVersionUnsupported {
        found: i64,
    },
    SourceUnavailable,
    AccessDenied,
    /// The item row named by a preview request no longer exists.
    ItemNotFound,
    /// The item is an indexed format with no preview (RAW). Refused before
    /// any byte is read.
    PreviewUnsupported,
    /// The item is above the preview byte cap. Refused rather than truncated.
    PreviewTooLarge,
    /// A different directory now occupies a registered path. Nothing was
    /// written; the caller must confirm adoption with the carried token.
    SourceReplacementRequiresConfirmation {
        replacement_token: String,
    },
}

impl CatalogError {
    /// Diagnostics only; never serialised into the error envelope.
    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::StoreUnavailable { detail } | Self::StoreCorrupt { detail } => Some(detail),
            _ => None,
        }
    }

    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidRequest => "INVALID_REQUEST",
            Self::SourceNotFound => "SOURCE_NOT_FOUND",
            Self::SourceExpired => "SOURCE_EXPIRED",
            Self::StaleCursor => "STALE_CURSOR",
            Self::SourceOverlaps { .. } => "SOURCE_OVERLAPS",
            Self::StoreUnavailable { .. } => "STORE_UNAVAILABLE",
            Self::StoreCorrupt { .. } => "STORE_CORRUPT",
            Self::StoreVersionUnsupported { .. } => "STORE_VERSION_UNSUPPORTED",
            Self::SourceUnavailable => "SOURCE_UNAVAILABLE",
            Self::AccessDenied => "ACCESS_DENIED",
            Self::ItemNotFound => "ITEM_NOT_FOUND",
            Self::PreviewUnsupported => "PREVIEW_UNSUPPORTED",
            Self::PreviewTooLarge => "PREVIEW_TOO_LARGE",
            Self::SourceReplacementRequiresConfirmation { .. } => {
                "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION"
            }
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::InvalidRequest => INVALID_REQUEST_MESSAGE.to_owned(),
            Self::SourceNotFound => SOURCE_NOT_FOUND_MESSAGE.to_owned(),
            Self::SourceExpired => SOURCE_EXPIRED_MESSAGE.to_owned(),
            Self::StaleCursor => STALE_CURSOR_MESSAGE.to_owned(),
            Self::SourceOverlaps { display_name, .. } => {
                format!("This folder overlaps \"{display_name}\". Choose a different folder.")
            }
            Self::StoreUnavailable { .. } => STORE_UNAVAILABLE_MESSAGE.to_owned(),
            Self::StoreCorrupt { .. } => STORE_CORRUPT_MESSAGE.to_owned(),
            Self::StoreVersionUnsupported { .. } => STORE_VERSION_UNSUPPORTED_MESSAGE.to_owned(),
            Self::SourceUnavailable => SOURCE_UNAVAILABLE_MESSAGE.to_owned(),
            Self::AccessDenied => ACCESS_DENIED_MESSAGE.to_owned(),
            Self::ItemNotFound => ITEM_NOT_FOUND_MESSAGE.to_owned(),
            Self::PreviewUnsupported => PREVIEW_UNSUPPORTED_MESSAGE.to_owned(),
            Self::PreviewTooLarge => PREVIEW_TOO_LARGE_MESSAGE.to_owned(),
            Self::SourceReplacementRequiresConfirmation { .. } => {
                SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION_MESSAGE.to_owned()
            }
        }
    }

    pub fn retryable(&self) -> bool {
        matches!(
            self,
            Self::SourceExpired
                | Self::StaleCursor
                | Self::StoreUnavailable { .. }
                | Self::SourceUnavailable
                | Self::AccessDenied
        )
    }

    /// The one-use confirmation token, and nothing else, for the single error
    /// that asks the caller to make a decision.
    pub fn replacement_token(&self) -> Option<String> {
        match self {
            Self::SourceReplacementRequiresConfirmation { replacement_token } => {
                Some(replacement_token.clone())
            }
            _ => None,
        }
    }

    pub fn conflict(&self) -> Option<Conflict> {
        match self {
            Self::SourceOverlaps {
                source_id,
                display_name,
                relation,
            } => Some(Conflict {
                source_id: source_id.clone(),
                display_name: display_name.clone(),
                relation: relation.as_str(),
            }),
            _ => None,
        }
    }

    pub fn envelope(&self) -> ErrorEnvelope {
        ErrorEnvelope {
            code: self.code(),
            message: self.message(),
            retryable: self.retryable(),
            conflict: self.conflict(),
            replacement_token: self.replacement_token(),
        }
    }
}

impl std::fmt::Display for CatalogError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code(), self.message())?;
        if let Some(detail) = self.detail() {
            write!(f, " ({detail})")?;
        }
        Ok(())
    }
}

impl std::error::Error for CatalogError {}

/// Map a raw SQLite failure onto the contract. Constraint violations are
/// programming or test errors and stay `STORE_UNAVAILABLE` only when they
/// surface through a repository function that does not expect them.
pub fn store_error_from_sql(error: &rusqlite::Error) -> CatalogError {
    use rusqlite::ErrorCode;

    if let rusqlite::Error::SqliteFailure(inner, message) = error {
        let detail = message
            .clone()
            .unwrap_or_else(|| format!("{:?}", inner.code));
        match inner.code {
            ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt => {
                return CatalogError::StoreCorrupt { detail };
            }
            _ => return CatalogError::StoreUnavailable { detail },
        }
    }
    CatalogError::StoreUnavailable {
        detail: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlap_is_the_only_error_with_a_conflict_object() {
        let overlap = CatalogError::SourceOverlaps {
            source_id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60".to_owned(),
            display_name: "Pictures".to_owned(),
            relation: OverlapRelation::ContainedBy,
        };
        let envelope = serde_json::to_value(overlap.envelope()).unwrap();
        assert_eq!(envelope["code"], "SOURCE_OVERLAPS");
        assert_eq!(
            envelope["message"],
            "This folder overlaps \"Pictures\". Choose a different folder."
        );
        assert_eq!(envelope["retryable"], false);
        assert_eq!(envelope["conflict"]["displayName"], "Pictures");
        assert_eq!(envelope["conflict"]["relation"], "contained_by");

        let other = serde_json::to_value(CatalogError::SourceNotFound.envelope()).unwrap();
        assert!(other.get("conflict").is_none());
        assert_eq!(
            other.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "message", "retryable"]
        );
    }
}
