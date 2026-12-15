//! Small building blocks every use case shares: the clock, paging and input validation.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::domain::{AppError, AppResult, ErrorType, ValidationIssue};

/// The time source handlers read "now" from. Production uses [`Clock::system`]; tests can pin a time.
#[derive(Debug, Clone, Copy)]
pub struct Clock {
    now: fn() -> DateTime<Utc>,
}

impl Clock {
    pub const fn system() -> Self {
        Self { now: Utc::now }
    }

    pub const fn from_fn(now: fn() -> DateTime<Utc>) -> Self {
        Self { now }
    }

    pub fn utc_now(&self) -> DateTime<Utc> {
        (self.now)()
    }
}

impl Default for Clock {
    fn default() -> Self {
        Self::system()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PagedList<T> {
    pub items: Vec<T>,
    pub page: i32,
    pub page_size: i32,
    pub total_count: i32,
    pub has_next_page: bool,
    pub has_previous_page: bool,
}

pub const DEFAULT_PAGE_SIZE: i32 = 25;
pub const MAX_PAGE_SIZE: i32 = 100;

/// Clamps a requested page to at least 1 and the page size to `1..=MAX_PAGE_SIZE`; returns
/// `(page, page_size, offset)`.
pub fn normalize_paging(page: Option<i32>, page_size: Option<i32>) -> (i32, i32, i64) {
    let page = page.unwrap_or(1).max(1);
    let page_size = page_size
        .unwrap_or(DEFAULT_PAGE_SIZE)
        .clamp(1, MAX_PAGE_SIZE);
    (page, page_size, i64::from(page - 1) * i64::from(page_size))
}

impl<T> PagedList<T> {
    pub fn new(items: Vec<T>, page: i32, page_size: i32, total_count: i32) -> Self {
        let has_next_page = (page as i64) * (page_size as i64) < (total_count as i64);
        let has_previous_page = page > 1;
        Self {
            items,
            page,
            page_size,
            total_count,
            has_next_page,
            has_previous_page,
        }
    }
}

#[derive(Default)]
pub struct Validator {
    issues: Vec<ValidationIssue>,
}

impl Validator {
    pub fn new() -> Self {
        Self { issues: Vec::new() }
    }

    /// Records `code` (`<Field>.<Rule>`) when `condition` is false. A field keeps only its first failing
    /// rule, so check rules in the order NotEmpty, length, format, numeric (conformance spec §5.1).
    pub fn check(&mut self, condition: bool, code: &str, description: &str) {
        let field = code.rsplit_once('.').map_or(code, |(field, _)| field);
        let already_failed = self
            .issues
            .iter()
            .any(|issue| issue.code.rsplit_once('.').is_some_and(|(f, _)| f == field));
        if !condition && !already_failed {
            self.issues.push(ValidationIssue {
                code: code.to_string(),
                description: description.to_string(),
                error_type: ErrorType::Validation,
            });
        }
    }

    pub fn not_empty(&mut self, value: &str, field: &str) {
        self.check(
            !value.trim().is_empty(),
            &format!("{field}.NotEmpty"),
            &format!("'{field}' must not be empty."),
        );
    }

    pub fn max_len(&mut self, value: &str, max: usize, field: &str) {
        self.check(
            value.chars().count() <= max,
            &format!("{field}.MaxLength"),
            &format!("'{field}' must be at most {max} characters."),
        );
    }

    pub fn min_len(&mut self, value: &str, min: usize, field: &str) {
        self.check(
            value.chars().count() >= min,
            &format!("{field}.MinLength"),
            &format!("'{field}' must be at least {min} characters."),
        );
    }

    pub fn not_nil_uuid(&mut self, id: Uuid, field: &str) {
        self.check(
            !id.is_nil(),
            &format!("{field}.NotEmpty"),
            &format!("'{field}' must not be empty."),
        );
    }

    pub fn email(&mut self, value: &str, field: &str) {
        let trimmed = value.trim();
        let valid = match trimmed.split_once('@') {
            Some((local, domain)) => {
                !local.is_empty() && !domain.is_empty() && !trimmed.contains(char::is_whitespace)
            }
            None => false,
        };
        self.check(
            valid,
            &format!("{field}.InvalidFormat"),
            &format!("'{field}' is not a valid email address."),
        );
    }

    pub fn finish(self) -> AppResult<()> {
        if self.issues.is_empty() {
            Ok(())
        } else {
            Err(AppError::validation(self.issues))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clock_paged_list_and_validator_cover_all_branches() {
        assert!(Clock::system().utc_now() <= Utc::now());
        fn epoch() -> DateTime<Utc> {
            DateTime::UNIX_EPOCH
        }
        assert_eq!(Clock::from_fn(epoch).utc_now(), DateTime::UNIX_EPOCH);

        assert_eq!(super::normalize_paging(None, None), (1, 25, 0));
        assert_eq!(super::normalize_paging(Some(0), Some(500)), (1, 100, 0));
        assert_eq!(super::normalize_paging(Some(3), Some(0)), (3, 1, 2));
        assert_eq!(
            super::normalize_paging(Some(i32::MAX), Some(100)),
            (i32::MAX, 100, (i64::from(i32::MAX) - 1) * 100)
        );
        let p1 = PagedList::new(vec![1, 2], 1, 2, 5);
        assert!(p1.has_next_page);
        assert!(!p1.has_previous_page);
        let p3 = PagedList::new(vec![5], 3, 2, 5);
        assert!(!p3.has_next_page);
        assert!(p3.has_previous_page);

        let mut ok_v = Validator::default();
        ok_v.not_empty("hello", "Name");
        ok_v.min_len("password", 8, "Password");
        ok_v.max_len("abc", 5, "Code");
        ok_v.not_nil_uuid(Uuid::now_v7(), "Id");
        ok_v.email("user@example.com", "Email");
        assert!(ok_v.finish().is_ok());

        let mut bad_v = Validator::new();
        bad_v.not_empty("   ", "Name");
        bad_v.min_len("short", 8, "Password");
        bad_v.max_len("toolong", 3, "Code");
        bad_v.not_nil_uuid(Uuid::nil(), "Id");
        bad_v.email("missing-at", "Email1");
        bad_v.email("bad @example.com", "Email2");
        let err = bad_v.finish().expect_err("validation fails");
        assert_eq!(err.error_type, ErrorType::Validation);
        assert_eq!(err.validation_errors.len(), 6);

        // Only the first failing rule of a field is reported.
        let mut first_wins = Validator::new();
        first_wins.not_empty("", "Email");
        first_wins.email("", "Email");
        first_wins.max_len("", 0, "Other");
        let err = first_wins.finish().expect_err("validation fails");
        let codes: Vec<_> = err
            .validation_errors
            .iter()
            .map(|e| e.code.as_str())
            .collect();
        assert_eq!(codes, ["Email.NotEmpty"]);
    }
}
