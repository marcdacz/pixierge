//! Identity folding for paths and names.
//!
//! The approved rule is Unicode NFC followed by Unicode lowercase. SQLite's
//! `NOCASE` collation is ASCII-only, so ordering and keyset comparison use the
//! folded column with the default binary collation.

use unicode_normalization::UnicodeNormalization;

/// NFC then lowercase, for `path_fold` and `name_fold`.
pub fn fold(value: &str) -> String {
    value.nfc().collect::<String>().to_lowercase()
}

/// Segment-aware containment over already-folded paths: `a` contains `b` only
/// when `b == a` or `b` continues after a `/` separator. `/Pictures2` is not
/// inside `/Pictures`.
pub fn contains(outer: &str, inner: &str) -> bool {
    if outer == inner {
        return true;
    }
    if outer == "/" {
        return inner.starts_with('/');
    }
    match inner.strip_prefix(outer) {
        Some(rest) => rest.starts_with('/'),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fold_case_and_composition_produces_nfc_lowercase() {
        assert_eq!(fold("Café"), "café");
        assert_eq!(fold("Cafe\u{301}"), "café");
        assert_eq!(fold("PHOTO.JPG"), "photo.jpg");
    }

    #[test]
    fn contains_for_nested_and_sibling_paths_is_segment_aware() {
        assert!(contains("/users/marc/pictures", "/users/marc/pictures"));
        assert!(contains("/users/marc/pictures", "/users/marc/pictures/sub"));
        assert!(!contains("/users/marc/pictures", "/users/marc/pictures2"));
        assert!(!contains(
            "/users/marc/pictures",
            "/users/marc/pictures-archive"
        ));
        assert!(contains("/", "/users"));
        assert!(contains("/", "/"));
    }
}
