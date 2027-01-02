//! Segment-scoped folder patterns for `search_items`.
//!
//! A pattern is matched against a folder's whole source-relative path, one
//! segment at a time. `*` matches zero or more characters inside one segment;
//! consecutive stars mean the same as one. Every other character is literal,
//! including spaces. The source root (`relative_path = ''`) has no segments and
//! never matches, so a folder-only query can only select real folders.
//!
//! Comparison happens on folded text: the pattern is folded once here and the
//! stored path is folded per segment when it is matched.

use super::error::CatalogError;
use super::fold;

/// Raw pattern size limit, in UTF-8 bytes, as approved for this slice.
pub const MAX_PATTERN_BYTES: usize = 512;

/// Validate a caller-supplied pattern and return its canonical folded form.
///
/// Canonical means: each segment NFC-normalised and lowercased with the same
/// rule as `folders.name_fold`, joined by `/`. `*` is retained; nothing is
/// trimmed, because a space is a legal path character.
pub fn validate(raw: &str) -> Result<String, CatalogError> {
    if raw.is_empty() || raw.len() > MAX_PATTERN_BYTES || raw.chars().any(char::is_control) {
        return Err(CatalogError::InvalidRequest);
    }
    if raw.starts_with('/') || raw.ends_with('/') {
        return Err(CatalogError::InvalidRequest);
    }
    let mut folded = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(CatalogError::InvalidRequest);
        }
        folded.push(fold::fold(segment));
    }
    Ok(folded.join("/"))
}

/// Whether a folded source-relative folder path satisfies a folded pattern.
///
/// Both arguments must already be canonical. The empty path is the source root
/// and never matches: it has no segment for the pattern to name.
pub fn matches(path_fold: &str, pattern_fold: &str) -> bool {
    if path_fold.is_empty() || pattern_fold.is_empty() {
        return false;
    }
    let path: Vec<&str> = path_fold.split('/').collect();
    let pattern: Vec<&str> = pattern_fold.split('/').collect();
    path.len() == pattern.len()
        && path
            .iter()
            .zip(pattern.iter())
            .all(|(name, pattern)| segment_matches(name, pattern))
}

/// Wildcard match over one path segment, by character. `*` consumes zero or
/// more characters within the segment; every other character must be equal.
fn segment_matches(name: &str, pattern: &str) -> bool {
    let name: Vec<char> = name.chars().collect();
    let pattern: Vec<char> = pattern.chars().collect();
    let (mut n, mut p) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut resume = 0usize;

    while n < name.len() {
        if p < pattern.len() && pattern[p] != '*' && pattern[p] == name[n] {
            n += 1;
            p += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            resume = n;
            p += 1;
        } else if let Some(star_index) = star {
            // Let the last star swallow one more character and retry.
            p = star_index + 1;
            resume += 1;
            n = resume;
        } else {
            return false;
        }
    }
    pattern[p..].iter().all(|c| *c == '*')
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folded(raw: &str) -> String {
        validate(raw).expect("pattern is valid")
    }

    #[test]
    fn pattern_canonical_form_folds_each_segment_and_keeps_stars() {
        assert_eq!(folded("Alp*"), "alp*");
        assert_eq!(folded("Alpine/20*"), "alpine/20*");
        assert_eq!(folded("Café"), "café");
        assert_eq!(folded("Cafe\u{301}"), "café");
        assert_eq!(folded("A  B/*"), "a  b/*");
    }

    #[test]
    fn pattern_validate_invalid_and_oversized_input_is_rejected() {
        for raw in [
            "",
            "/Alpine",
            "Alpine/",
            "Alpine//2024",
            ".",
            "..",
            "Alpine/./2024",
            "Alpine/../2024",
            "bad\u{0}name",
            "bad\tname",
        ] {
            assert!(validate(raw).is_err(), "{raw:?} must be rejected");
        }
        assert!(validate(&"a".repeat(MAX_PATTERN_BYTES)).is_ok());
        assert!(validate(&"a".repeat(MAX_PATTERN_BYTES + 1)).is_err());
        // 512 bytes, not 512 characters.
        assert!(validate(&"é".repeat(257)).is_err());
    }

    #[test]
    fn pattern_matches_is_segment_scoped_and_anchored() {
        assert!(matches("alp", "alp*"));
        assert!(matches("alpine", "alp*"));
        assert!(matches("alpine/2024", "alpine/20*"));
        assert!(matches("alpine/2024", "alpine/*"));
        assert!(matches("alpine/2024", "al*/*"));
        assert!(matches("a/b/c", "*/*/*"));
        assert!(matches("a/b/c", "a/*/c"));
        assert!(matches("a/b/c", "a/b/c"));

        // Anchored at both ends: no suffix, no prefix, no cross-segment star.
        assert!(!matches("alpine/2024", "2024"));
        assert!(!matches("alpine/2024", "alpine"));
        assert!(!matches("alpine/2024", "alp*"));
        assert!(!matches("alpine/2024", "alpine/2024/extra"));
        assert!(!matches("alpine/2024", "*2024"));
        assert!(!matches("alpine/2024", "alpine*"));
        // One segment cannot reach a nested folder.
        assert!(!matches("alpine/2024", "*"));
        assert!(matches("alpine", "*"));
    }

    #[test]
    fn pattern_matches_empty_source_root_never_matches() {
        assert!(!matches("", "*"));
        assert!(!matches("", "pictures"));
    }

    #[test]
    fn pattern_matches_stars_within_a_segment_match_zero_or_more_characters() {
        assert!(matches("2024", "20*"));
        assert!(matches("2024", "*24"));
        assert!(matches("2024", "*02*"));
        assert!(matches("2024", "****"));
        assert!(matches("2024", "2024*"));
        assert!(matches("2024", "*2024"));
        assert!(!matches("", "*"));
        assert!(matches("x", "*"));
        assert!(!matches("20244", "2024"));
        assert!(!matches("2024", "2025"));
        assert!(matches("café", "caf*"));
        // `?` is literal, not a single-character wildcard.
        assert!(!matches("café", "caf?"));
    }

    #[test]
    fn pattern_matches_spaces_and_literal_characters_are_not_special() {
        assert!(matches("a b", "a b"));
        assert!(matches("a b", "a *"));
        assert!(!matches("a  b", "a b"));
        assert!(matches("100%_done\\x's", "100%_done\\x's"));
        assert!(matches("100%_done\\x's", "100*"));
        assert!(!matches("100xdone", "100%*"));
        assert!(matches("star*name", "star*name"));
        assert!(matches("starname", "star*name"));
        assert!(!matches("star", "star*name"));
    }
}
