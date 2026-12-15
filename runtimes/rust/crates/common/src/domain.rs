use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum ErrorType {
    Failure = 0,
    Validation = 1,
    Problem = 2,
    NotFound = 3,
    Conflict = 4,
}

impl Serialize for ErrorType {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        serializer.serialize_u8(*self as u8)
    }
}

impl<'de> Deserialize<'de> for ErrorType {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = u8::deserialize(deserializer)?;
        Ok(match raw {
            1 => Self::Validation,
            2 => Self::Problem,
            3 => Self::NotFound,
            4 => Self::Conflict,
            _ => Self::Failure,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidationIssue {
    pub code: String,
    pub description: String,
    #[serde(rename = "type")]
    pub error_type: ErrorType,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppError {
    pub code: String,
    pub description: String,
    pub error_type: ErrorType,
    pub validation_errors: Vec<ValidationIssue>,
}

impl AppError {
    pub fn failure(code: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            description: description.into(),
            error_type: ErrorType::Failure,
            validation_errors: Vec::new(),
        }
    }

    pub fn problem(code: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            description: description.into(),
            error_type: ErrorType::Problem,
            validation_errors: Vec::new(),
        }
    }

    pub fn not_found(code: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            description: description.into(),
            error_type: ErrorType::NotFound,
            validation_errors: Vec::new(),
        }
    }

    pub fn conflict(code: impl Into<String>, description: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            description: description.into(),
            error_type: ErrorType::Conflict,
            validation_errors: Vec::new(),
        }
    }

    pub fn validation(issues: Vec<ValidationIssue>) -> Self {
        Self {
            code: "General.Validation".to_string(),
            description: "One or more validation errors occurred.".to_string(),
            error_type: ErrorType::Validation,
            validation_errors: issues,
        }
    }

    pub fn single_validation(code: impl Into<String>, description: impl Into<String>) -> Self {
        Self::validation(vec![ValidationIssue {
            code: code.into(),
            description: description.into(),
            error_type: ErrorType::Validation,
        }])
    }
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.description)
    }
}

impl std::error::Error for AppError {}

pub type AppResult<T> = Result<T, AppError>;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainEventEnvelope {
    pub id: Uuid,
    pub event_type: String,
    pub content: serde_json::Value,
    pub occurred_on_utc: DateTime<Utc>,
}

impl DomainEventEnvelope {
    pub fn new<T: Serialize>(
        event_type: &str,
        occurred_on_utc: DateTime<Utc>,
        payload: &T,
    ) -> Self {
        let id = Uuid::now_v7();
        let mut content = serde_json::to_value(payload).unwrap_or(serde_json::Value::Null);
        if let serde_json::Value::Object(ref mut map) = content {
            map.insert("id".to_string(), serde_json::Value::String(id.to_string()));
            map.insert(
                "occurredOnUtc".to_string(),
                serde_json::to_value(occurred_on_utc).unwrap_or(serde_json::Value::Null),
            );
        }
        Self {
            id,
            event_type: event_type.to_string(),
            content,
            occurred_on_utc,
        }
    }
}

pub fn format_utc_rfc3339(dt: &DateTime<Utc>) -> String {
    dt.to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub mod iso_utc {
    use chrono::{DateTime, Utc};
    use serde::{self, Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(date: &DateTime<Utc>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&date.to_rfc3339_opts(chrono::SecondsFormat::Micros, true))
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<DateTime<Utc>, D::Error>
    where
        D: Deserializer<'de>,
    {
        DateTime::<Utc>::deserialize(deserializer)
    }
}

pub mod iso_utc_opt {
    use chrono::{DateTime, Utc};
    use serde::{self, Deserialize, Deserializer, Serializer};

    pub fn serialize<S>(date: &Option<DateTime<Utc>>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match date {
            Some(dt) => {
                serializer.serialize_some(&dt.to_rfc3339_opts(chrono::SecondsFormat::Micros, true))
            }
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<DateTime<Utc>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        Option::<DateTime<Utc>>::deserialize(deserializer)
    }
}

#[cfg(test)]
mod tests {
    use chrono::TimeZone;

    use super::*;

    #[derive(Debug, Serialize, Deserialize, PartialEq)]
    struct TimestampHolder {
        #[serde(with = "iso_utc")]
        required: DateTime<Utc>,
        #[serde(with = "iso_utc_opt")]
        optional: Option<DateTime<Utc>>,
    }

    #[test]
    fn error_type_serializes_and_deserializes_all_variants() {
        let cases = [
            (ErrorType::Failure, 0u8),
            (ErrorType::Validation, 1),
            (ErrorType::Problem, 2),
            (ErrorType::NotFound, 3),
            (ErrorType::Conflict, 4),
        ];
        for (variant, expected_num) in cases {
            let json = serde_json::to_string(&variant).expect("serialize");
            assert_eq!(json, expected_num.to_string());
            let decoded: ErrorType = serde_json::from_str(&json).expect("deserialize");
            assert_eq!(decoded, variant);
        }
        let fallback: ErrorType = serde_json::from_str("99").expect("unknown maps to failure");
        assert_eq!(fallback, ErrorType::Failure);
    }

    #[test]
    fn app_error_constructors_and_display_cover_all_types() {
        let f = AppError::failure("Sys.Fail", "boom");
        assert_eq!(f.error_type, ErrorType::Failure);
        assert_eq!(f.to_string(), "Sys.Fail: boom");

        let p = AppError::problem("Dom.Problem", "invalid state");
        assert_eq!(p.error_type, ErrorType::Problem);

        let nf = AppError::not_found("Dom.NotFound", "missing");
        assert_eq!(nf.error_type, ErrorType::NotFound);

        let cf = AppError::conflict("Dom.Conflict", "duplicate");
        assert_eq!(cf.error_type, ErrorType::Conflict);

        let v = AppError::single_validation("Field.Req", "Field is required.");
        assert_eq!(v.error_type, ErrorType::Validation);
        assert_eq!(v.code, "General.Validation");
        assert_eq!(v.validation_errors.len(), 1);
        assert_eq!(v.validation_errors[0].code, "Field.Req");
    }

    #[test]
    fn domain_event_envelope_stamps_metadata_and_timestamp_helpers_roundtrip() {
        let ts = Utc.with_ymd_and_hms(2026, 12, 3, 10, 20, 30).unwrap();
        let env =
            DomainEventEnvelope::new("SampleEvent", ts, &serde_json::json!({ "sku": "SRV-1" }));
        assert_eq!(env.event_type, "SampleEvent");
        assert_eq!(
            env.content["id"].as_str(),
            Some(env.id.to_string().as_str())
        );
        assert!(env.content["occurredOnUtc"].is_string());

        let scalar_env = DomainEventEnvelope::new("ScalarEvent", ts, &"plain");
        assert_eq!(
            scalar_env.content,
            serde_json::Value::String("plain".into())
        );

        assert!(format_utc_rfc3339(&ts).ends_with("Z"));

        let holder_some = TimestampHolder {
            required: ts,
            optional: Some(ts),
        };
        let encoded = serde_json::to_string(&holder_some).expect("encode some");
        let decoded: TimestampHolder = serde_json::from_str(&encoded).expect("decode some");
        assert_eq!(decoded, holder_some);

        let holder_none = TimestampHolder {
            required: ts,
            optional: None,
        };
        let encoded_none = serde_json::to_string(&holder_none).expect("encode none");
        let decoded_none: TimestampHolder =
            serde_json::from_str(&encoded_none).expect("decode none");
        assert_eq!(decoded_none, holder_none);
    }
}
