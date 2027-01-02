//! UTC ISO-8601 timestamps without pulling in a date-time dependency.
//!
//! The catalog stores second-resolution instants (`registered_at`,
//! `created_at`, …) and microsecond-free item modification times derived from
//! `fstat`. Format is always `YYYY-MM-DDTHH:MM:SSZ`.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now() -> String {
    format_system_time(SystemTime::now())
}

pub fn format_system_time(time: SystemTime) -> String {
    match time.duration_since(UNIX_EPOCH) {
        Ok(elapsed) => format_unix(elapsed.as_secs() as i64),
        Err(_) => format_unix(0),
    }
}

pub fn format_unix(seconds: i64) -> String {
    let seconds = seconds.max(0);
    let days = seconds.div_euclid(86_400);
    let remainder = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    let hour = remainder / 3_600;
    let minute = (remainder % 3_600) / 60;
    let second = remainder % 60;
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z")
}

/// A file-system timestamp (`mtime`) expressed in Unix nanoseconds.
pub fn format_unix_nanos(nanos: i64) -> String {
    format_unix(nanos.div_euclid(1_000_000_000))
}

/// Explicit, file-name-safe form used for preserved rebuild copies:
/// `2026-12-11T09-40-02Z`.
pub fn file_stamp() -> String {
    now().replace(':', "-")
}

/// Howard Hinnant's `civil_from_days`, valid for the proleptic Gregorian
/// calendar and all dates the store can hold.
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_prime + 2) / 5 + 1) as u32;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    } as u32;
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn timefmt_formats_known_instants_as_utc_iso_8601() {
        assert_eq!(format_unix(0), "1970-01-01T00:00:00Z");
        assert_eq!(format_unix(951_782_400), "2000-02-29T00:00:00Z");
        assert_eq!(format_unix(1_797_021_287), "2026-12-11T20:34:47Z");
        assert_eq!(
            format_unix_nanos(1_797_021_287_500_000_000),
            "2026-12-11T20:34:47Z"
        );
        assert_eq!(format_unix(-5), "1970-01-01T00:00:00Z");
    }

    #[test]
    fn timefmt_file_stamp_of_current_time_is_file_name_safe() {
        let stamp = file_stamp();
        assert!(!stamp.contains(':'));
        assert!(stamp.ends_with('Z'));
        assert_eq!(stamp.len(), 20);
    }
}
