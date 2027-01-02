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
    fn error_overlap_is_the_only_variant_with_a_conflict_object() {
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

    #[test]
    fn error_every_variant_carries_approved_code_message_and_retryability() {
        let cases: &[(CatalogError, &str, &str, bool)] = &[
            (
                CatalogError::InvalidRequest,
                "INVALID_REQUEST",
                INVALID_REQUEST_MESSAGE,
                false,
            ),
            (
                CatalogError::SourceNotFound,
                "SOURCE_NOT_FOUND",
                SOURCE_NOT_FOUND_MESSAGE,
                false,
            ),
            (
                CatalogError::SourceExpired,
                "SOURCE_EXPIRED",
                SOURCE_EXPIRED_MESSAGE,
                true,
            ),
            (
                CatalogError::StaleCursor,
                "STALE_CURSOR",
                STALE_CURSOR_MESSAGE,
                true,
            ),
            (
                CatalogError::SourceOverlaps {
                    source_id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60".to_owned(),
                    display_name: "Pictures".to_owned(),
                    relation: OverlapRelation::Contains,
                },
                "SOURCE_OVERLAPS",
                "This folder overlaps \"Pictures\". Choose a different folder.",
                false,
            ),
            (
                CatalogError::StoreUnavailable {
                    detail: "startup detail".to_owned(),
                },
                "STORE_UNAVAILABLE",
                STORE_UNAVAILABLE_MESSAGE,
                true,
            ),
            (
                CatalogError::StoreCorrupt {
                    detail: "damaged detail".to_owned(),
                },
                "STORE_CORRUPT",
                STORE_CORRUPT_MESSAGE,
                false,
            ),
            (
                CatalogError::StoreVersionUnsupported { found: 7 },
                "STORE_VERSION_UNSUPPORTED",
                STORE_VERSION_UNSUPPORTED_MESSAGE,
                false,
            ),
            (
                CatalogError::SourceUnavailable,
                "SOURCE_UNAVAILABLE",
                SOURCE_UNAVAILABLE_MESSAGE,
                true,
            ),
            (
                CatalogError::AccessDenied,
                "ACCESS_DENIED",
                ACCESS_DENIED_MESSAGE,
                true,
            ),
            (
                CatalogError::ItemNotFound,
                "ITEM_NOT_FOUND",
                ITEM_NOT_FOUND_MESSAGE,
                false,
            ),
            (
                CatalogError::PreviewUnsupported,
                "PREVIEW_UNSUPPORTED",
                PREVIEW_UNSUPPORTED_MESSAGE,
                false,
            ),
            (
                CatalogError::PreviewTooLarge,
                "PREVIEW_TOO_LARGE",
                PREVIEW_TOO_LARGE_MESSAGE,
                false,
            ),
            (
                CatalogError::SourceReplacementRequiresConfirmation {
                    replacement_token: "tok-1".to_owned(),
                },
                "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
                SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION_MESSAGE,
                false,
            ),
        ];
        for (error, code, message, retryable) in cases {
            assert_eq!(error.code(), *code);
            assert_eq!(error.message(), *message);
            assert_eq!(error.retryable(), *retryable, "{code}");
        }
    }

    #[test]
    fn error_special_fields_exist_only_where_the_contract_defines_them() {
        let unavailable = CatalogError::StoreUnavailable {
            detail: "startup detail".to_owned(),
        };
        assert_eq!(unavailable.detail(), Some("startup detail"));
        let corrupt = CatalogError::StoreCorrupt {
            detail: "damaged detail".to_owned(),
        };
        assert_eq!(corrupt.detail(), Some("damaged detail"));
        // A message-only variant never leaks a diagnostic detail.
        assert_eq!(CatalogError::InvalidRequest.detail(), None);
        assert_eq!(CatalogError::SourceNotFound.detail(), None);

        let replacement = CatalogError::SourceReplacementRequiresConfirmation {
            replacement_token: "tok-1".to_owned(),
        };
        assert_eq!(replacement.replacement_token().as_deref(), Some("tok-1"));
        assert_eq!(CatalogError::InvalidRequest.replacement_token(), None);

        let overlap = CatalogError::SourceOverlaps {
            source_id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60".to_owned(),
            display_name: "Pictures".to_owned(),
            relation: OverlapRelation::Contains,
        };
        let conflict = overlap.conflict().expect("overlap carries a conflict");
        assert_eq!(conflict.source_id, "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60");
        assert_eq!(conflict.display_name, "Pictures");
        assert_eq!(conflict.relation, "contains");
        assert_eq!(CatalogError::SourceNotFound.conflict(), None);
        assert_eq!(
            overlap.envelope().conflict.map(|c| c.relation.to_owned()),
            Some("contains".to_owned())
        );
    }

    #[test]
    fn error_display_renders_code_message_with_optional_parenthesised_detail() {
        assert_eq!(
            CatalogError::InvalidRequest.to_string(),
            "INVALID_REQUEST: The request is invalid."
        );
        assert_eq!(
            CatalogError::StoreCorrupt {
                detail: "damaged detail".to_owned()
            }
            .to_string(),
            "STORE_CORRUPT: The library store is damaged. Keep a copy and start a \
             new library. (damaged detail)"
        );
        assert_eq!(
            CatalogError::StoreUnavailable {
                detail: "startup detail".to_owned()
            }
            .to_string(),
            "STORE_UNAVAILABLE: The library store cannot be opened. Try again. \
             (startup detail)"
        );
    }

    #[test]
    fn error_envelope_carries_exactly_the_contract_defined_fields() {
        let overlap = serde_json::to_value(
            CatalogError::SourceOverlaps {
                source_id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60".to_owned(),
                display_name: "Pictures".to_owned(),
                relation: OverlapRelation::ContainedBy,
            }
            .envelope(),
        )
        .unwrap();
        assert_eq!(
            overlap.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "conflict", "message", "retryable"]
        );

        let replacement = serde_json::to_value(
            CatalogError::SourceReplacementRequiresConfirmation {
                replacement_token: "tok-1".to_owned(),
            }
            .envelope(),
        )
        .unwrap();
        assert_eq!(
            replacement.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "message", "replacementToken", "retryable"]
        );
        assert_eq!(replacement["replacementToken"], "tok-1");
        assert!(replacement.get("conflict").is_none());

        // A plain error is the three approved fields and nothing else.
        let plain = serde_json::to_value(CatalogError::ItemNotFound.envelope()).unwrap();
        assert_eq!(
            plain.as_object().unwrap().keys().collect::<Vec<_>>(),
            vec!["code", "message", "retryable"]
        );
        assert_eq!(plain["retryable"], false);
    }

    #[test]
    fn error_sqlite_failures_map_onto_the_three_store_codes() {
        let not_a_database = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(26), // SQLITE_NOTADB
            Some("file is not a database".to_owned()),
        );
        assert_eq!(
            store_error_from_sql(&not_a_database),
            CatalogError::StoreCorrupt {
                detail: "file is not a database".to_owned()
            }
        );

        let corrupt = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(0xb), // SQLITE_CORRUPT
            Some("database disk image is malformed".to_owned()),
        );
        assert_eq!(
            store_error_from_sql(&corrupt),
            CatalogError::StoreCorrupt {
                detail: "database disk image is malformed".to_owned()
            }
        );

        // A message-less failure falls back to the debug code as its detail.
        let silent = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(0x5), // SQLITE_BUSY
            None,
        );
        match store_error_from_sql(&silent) {
            CatalogError::StoreUnavailable { detail } => {
                assert!(detail.contains("DatabaseBusy"), "{detail}");
            }
            other => panic!("unexpected error {other:?}"),
        }

        let busy = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(0x5), // SQLITE_BUSY
            Some("database is locked".to_owned()),
        );
        assert_eq!(
            store_error_from_sql(&busy),
            CatalogError::StoreUnavailable {
                detail: "database is locked".to_owned()
            }
        );

        // Anything that is not a SQLite failure is a store failure too, with
        // the error text as its detail.
        let query = rusqlite::Error::QueryReturnedNoRows;
        assert_eq!(
            store_error_from_sql(&query),
            CatalogError::StoreUnavailable {
                detail: query.to_string()
            }
        );
    }

    #[test]
    fn error_relation_as_str_returns_the_wire_forms() {
        assert_eq!(OverlapRelation::Contains.as_str(), "contains");
        assert_eq!(OverlapRelation::ContainedBy.as_str(), "contained_by");
    }
}
