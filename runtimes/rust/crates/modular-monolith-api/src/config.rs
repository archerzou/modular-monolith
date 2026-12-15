//! Host configuration, read from environment variables with .NET-style `Section__Key` names.

use std::env;

use modular_monolith_common::auth::is_known_insecure_jwt_secret;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::event_bus::EventBusConfig;
use modular_monolith_common::event_bus::EventBusOptions;
use modular_monolith_common::event_bus::EventBusTransport;
use modular_monolith_common::event_bus::RabbitMqOptions;
use modular_monolith_common::outbox::OutboxOptions;
use modular_monolith_common::web::TrustedProxies;

#[derive(Debug, Clone)]
pub struct AppConfig {
    pub port: u16,
    pub database_url: String,
    pub apply_migrations: bool,
    pub seed_demo_data: bool,
    pub auth_config: AuthConfig,
    pub event_bus: EventBusConfig,
    pub outbox: OutboxOptions,
    pub auth_rate_limit_permits: u32,
    pub auth_rate_limit_window_seconds: u64,
    pub trusted_proxies: TrustedProxies,
    pub otel_service_name: String,
    pub otlp_endpoint: Option<String>,
    /// `OTEL_METRIC_EXPORT_INTERVAL` in milliseconds (default 60000).
    pub otel_metric_export_interval_ms: u64,
    pub expose_demo_personas: bool,
    pub allowed_origins: Vec<String>,
    pub is_development: bool,
}

impl AppConfig {
    pub fn from_env() -> Result<Self, String> {
        Self::from_lookup(|key| env::var(key).ok())
    }

    pub fn from_lookup<F>(lookup: F) -> Result<Self, String>
    where
        F: Fn(&str) -> Option<String>,
    {
        let port = read_port(&lookup);
        let database_url = read_non_empty(
            &lookup,
            &["DATABASE_URL", "ConnectionStrings__Database"],
        )
        .unwrap_or_else(|| {
            "Host=localhost;Port=5432;Database=modular_monolith;Username=modular_monolith;Password=modular_monolith_dev_password"
                .to_string()
        });

        let apply_migrations = read_bool(
            &lookup,
            &[
                "Database__ApplyMigrationsOnStartup",
                "DATABASE_APPLY_MIGRATIONS",
            ],
            true,
        );
        let seed_demo_data = read_bool(
            &lookup,
            &["Database__SeedDemoData", "DATABASE_SEED_DEMO_DATA"],
            false,
        );

        let auth_mode = read_non_empty(&lookup, &["Authentication__Mode", "AUTH_MODE"])
            .unwrap_or_else(|| "LocalJwt".into());
        let oidc_authority = read_non_empty(
            &lookup,
            &["Authentication__Oidc__Authority", "AUTH_OIDC_AUTHORITY"],
        );
        let oidc_audience = read_non_empty(
            &lookup,
            &["Authentication__Oidc__Audience", "AUTH_OIDC_AUDIENCE"],
        );
        let oidc_metadata_address = read_non_empty(
            &lookup,
            &[
                "Authentication__Oidc__MetadataAddress",
                "AUTH_OIDC_METADATA_ADDRESS",
            ],
        );
        let is_dev = read_non_empty(&lookup, &["ASPNETCORE_ENVIRONMENT", "RUST_ENV", "APP_ENV"])
            .map(|s| s.eq_ignore_ascii_case("Development"))
            .unwrap_or(false);

        let seed_demo_data = seed_demo_data && is_dev && auth_mode.eq_ignore_ascii_case("LocalJwt");
        if auth_mode.eq_ignore_ascii_case("Oidc") && oidc_audience.is_none() {
            return Err("Authentication:Oidc:Audience is required in OIDC mode".into());
        }

        let oidc_require_https_metadata = read_bool(
            &lookup,
            &[
                "Authentication__Oidc__RequireHttpsMetadata",
                "AUTH_OIDC_REQUIRE_HTTPS",
            ],
            true,
        );
        let oidc_auto_provision = read_bool(
            &lookup,
            &[
                "Authentication__Oidc__AutoProvisionUsers",
                "AUTH_OIDC_AUTO_PROVISION_USERS",
            ],
            true,
        );

        let jwt_issuer = read_non_empty(&lookup, &["Jwt__Issuer", "JWT_ISSUER"])
            .unwrap_or_else(|| "modular-monolith-api".into());
        let jwt_audience = read_non_empty(&lookup, &["Jwt__Audience", "JWT_AUDIENCE"])
            .unwrap_or_else(|| "modular-monolith-web".into());
        let jwt_secret_key = read_non_empty(&lookup, &["Jwt__SecretKey", "JWT_SECRET_KEY"])
            .unwrap_or_else(|| {
                if is_dev {
                    "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
                        .to_string()
                } else {
                    String::new()
                }
            });
        let jwt_expiration_minutes = read_parsed(
            &lookup,
            &["Jwt__ExpirationInMinutes", "JWT_EXPIRATION_MINUTES"],
            60,
        );

        let auth_config = AuthConfig {
            mode: auth_mode,
            oidc_authority,
            oidc_audience,
            oidc_metadata_address,
            oidc_require_https_metadata,
            oidc_auto_provision_users: oidc_auto_provision,
            jwt_issuer,
            jwt_audience,
            jwt_secret_key,
            jwt_expiration_minutes,
        };

        let transport = EventBusTransport::parse(
            &read_non_empty(&lookup, &["EventBus__Transport"]).unwrap_or_default(),
        )?;
        let rabbit_defaults = RabbitMqOptions::default();
        let event_bus = EventBusConfig {
            transport,
            options: EventBusOptions {
                channel_capacity: read_parsed(&lookup, &["EventBus__ChannelCapacity"], 1024),
                max_delivery_attempts: read_parsed(&lookup, &["EventBus__MaxDeliveryAttempts"], 3),
                initial_retry_delay_ms: read_parsed(
                    &lookup,
                    &["EventBus__InitialRetryDelayMs"],
                    75,
                ),
                consumer_concurrency: read_at_least_one(
                    &lookup,
                    "EventBus__ConsumerConcurrency",
                    4,
                ),
            },
            rabbitmq: RabbitMqOptions {
                connection_string: read_non_empty(
                    &lookup,
                    &["EventBus__RabbitMq__ConnectionString"],
                )
                .unwrap_or(rabbit_defaults.connection_string),
                exchange: read_non_empty(&lookup, &["EventBus__RabbitMq__Exchange"])
                    .unwrap_or(rabbit_defaults.exchange),
            },
        };
        let outbox_defaults = OutboxOptions::default();
        let outbox = OutboxOptions {
            max_attempts: read_parsed(
                &lookup,
                &["Outbox__MaxAttempts"],
                outbox_defaults.max_attempts,
            ),
            retry_delay_seconds: read_parsed(
                &lookup,
                &["Outbox__RetryDelaySeconds"],
                outbox_defaults.retry_delay_seconds,
            ),
            retention_days: read_parsed(
                &lookup,
                &["Outbox__RetentionDays"],
                outbox_defaults.retention_days,
            ),
            workers: read_at_least_one(&lookup, "Outbox__Workers", outbox_defaults.workers),
        };
        let auth_rate_limit_permits = read_parsed(&lookup, &["RateLimiting__AuthPermitLimit"], 20);
        let auth_rate_limit_window_seconds =
            read_parsed(&lookup, &["RateLimiting__AuthWindowSeconds"], 60);
        let trusted_proxies = TrustedProxies::parse(
            &read_non_empty(&lookup, &["ForwardedHeaders__TrustedProxies"]).unwrap_or_default(),
        )?;

        let otel_service_name = read_non_empty(&lookup, &["OTEL_SERVICE_NAME"])
            .unwrap_or_else(|| "ModularMonolith.Api".into());
        let otel_metric_export_interval_ms =
            read_parsed(&lookup, &["OTEL_METRIC_EXPORT_INTERVAL"], 60_000u64);
        let otlp_endpoint = read_non_empty(
            &lookup,
            &[
                "OTEL_EXPORTER_OTLP_HTTP_ENDPOINT",
                "OTEL_EXPORTER_OTLP_ENDPOINT",
            ],
        );

        let mut allowed_origins = Vec::new();
        for idx in 0..10 {
            let key = format!("Cors__AllowedOrigins__{idx}");
            if let Some(raw) = read_non_empty(&lookup, &[&key]) {
                allowed_origins.push(raw);
            }
        }

        let expose_demo_personas = seed_demo_data && !auth_config.is_oidc_mode();
        let cfg = Self {
            port,
            database_url,
            apply_migrations,
            seed_demo_data,
            auth_config,
            event_bus,
            outbox,
            auth_rate_limit_permits,
            auth_rate_limit_window_seconds,
            trusted_proxies,
            otel_service_name,
            otlp_endpoint,
            otel_metric_export_interval_ms,
            expose_demo_personas,
            allowed_origins,
            is_development: is_dev,
        };
        cfg.validate()?;
        Ok(cfg)
    }

    pub fn validate(&self) -> Result<(), String> {
        if !self.auth_config.is_oidc_mode() {
            if self.auth_config.jwt_secret_key.len() < 64 {
                return Err(
                    "Jwt:SecretKey must be at least 64 bytes for HS512 when Authentication:Mode is LocalJwt."
                        .to_string(),
                );
            }
            if !self.is_development
                && is_known_insecure_jwt_secret(&self.auth_config.jwt_secret_key)
            {
                return Err(
                    "Jwt:SecretKey cannot use a development or placeholder secret outside Development."
                        .to_string(),
                );
            }
        }
        if self.auth_config.is_oidc_mode()
            && self
                .auth_config
                .oidc_authority
                .as_deref()
                .unwrap_or("")
                .trim()
                .is_empty()
        {
            return Err(
                "Authentication:Oidc:Authority must be configured when Authentication:Mode is Oidc."
                    .to_string(),
            );
        }
        if self.event_bus.options.channel_capacity == 0
            || self.event_bus.options.max_delivery_attempts == 0
        {
            return Err(
                "EventBus:ChannelCapacity and EventBus:MaxDeliveryAttempts must be positive."
                    .into(),
            );
        }
        if self.event_bus.transport == EventBusTransport::RabbitMq
            && self.event_bus.rabbitmq.connection_string.trim().is_empty()
        {
            return Err("EventBus:RabbitMq:ConnectionString is required when EventBus:Transport is RabbitMq.".into());
        }
        if self.outbox.max_attempts < 1 || self.outbox.retry_delay_seconds < 0 {
            return Err(
                "Outbox:MaxAttempts must be positive and Outbox:RetryDelaySeconds non-negative."
                    .into(),
            );
        }
        if self.auth_rate_limit_permits == 0 || self.auth_rate_limit_window_seconds == 0 {
            return Err(
                "RateLimiting:AuthPermitLimit and RateLimiting:AuthWindowSeconds must be positive."
                    .into(),
            );
        }
        Ok(())
    }
}

fn read_non_empty<F>(lookup: &F, keys: &[&str]) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    for &k in keys {
        if let Some(val) = lookup(k) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn read_port<F>(lookup: &F) -> u16
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw) = read_non_empty(lookup, &["PORT", "ASPNETCORE_HTTP_PORTS"]) {
        let first = raw.split([';', ',']).next().unwrap_or("8080").trim();
        if let Ok(port) = first.parse::<u16>() {
            return port;
        }
    }
    8080
}

fn read_bool<F>(lookup: &F, keys: &[&str], default_val: bool) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    let Some(raw) = read_non_empty(lookup, keys) else {
        return default_val;
    };
    match raw.to_ascii_lowercase().as_str() {
        "true" | "1" | "yes" => true,
        "false" | "0" | "no" => false,
        _ => default_val,
    }
}

fn read_parsed<F, T>(lookup: &F, keys: &[&str], default_val: T) -> T
where
    F: Fn(&str) -> Option<String>,
    T: std::str::FromStr,
{
    read_non_empty(lookup, keys)
        .and_then(|s| s.parse::<T>().ok())
        .unwrap_or(default_val)
}

/// A count of workers or consumers: a value below 1 means 1.
fn read_at_least_one<F>(lookup: &F, key: &str, default_val: usize) -> usize
where
    F: Fn(&str) -> Option<String>,
{
    match read_non_empty(lookup, &[key]).map(|s| s.parse::<i64>()) {
        Some(Ok(value)) => usize::try_from(value.max(1)).unwrap_or(usize::MAX),
        _ => default_val,
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn map_lookup(entries: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let map: HashMap<String, String> = entries
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        move |k: &str| map.get(k).cloned()
    }

    #[test]
    fn app_config_defaults_and_custom_overrides_parse_cleanly() {
        // Outside Development, missing JWT_SECRET_KEY must fail fast
        assert!(AppConfig::from_lookup(map_lookup(&[])).is_err());
        assert!(AppConfig::from_lookup(map_lookup(&[(
            "JWT_SECRET_KEY",
            "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
        )]))
        .is_err());

        let default_cfg =
            AppConfig::from_lookup(map_lookup(&[("ASPNETCORE_ENVIRONMENT", "Development")]))
                .expect("development default config valid");
        assert_eq!(default_cfg.port, 8080);
        assert!(default_cfg.apply_migrations);
        assert!(!default_cfg.seed_demo_data);
        assert!(!default_cfg.expose_demo_personas);
        assert_eq!(default_cfg.auth_config.mode, "LocalJwt");
        assert_eq!(default_cfg.event_bus.transport, EventBusTransport::InMemory);
        assert_eq!(default_cfg.event_bus.options.channel_capacity, 1024);
        assert_eq!(default_cfg.event_bus.options.max_delivery_attempts, 3);
        assert_eq!(default_cfg.event_bus.options.initial_retry_delay_ms, 75);
        assert_eq!(default_cfg.event_bus.options.consumer_concurrency, 4);
        assert_eq!(default_cfg.outbox.workers, 4);
        assert_eq!(default_cfg.outbox.max_attempts, 10);
        assert_eq!(default_cfg.outbox.retry_delay_seconds, 30);
        assert_eq!(default_cfg.auth_rate_limit_permits, 20);
        assert_eq!(default_cfg.auth_rate_limit_window_seconds, 60);

        let custom_cfg = AppConfig::from_lookup(map_lookup(&[
            ("ASPNETCORE_HTTP_PORTS", "9090;9091"),
            ("DATABASE_URL", "postgres://u:p@localhost:5432/db"),
            ("DATABASE_APPLY_MIGRATIONS", "false"),
            ("DATABASE_SEED_DEMO_DATA", "0"),
            ("RUST_ENV", "Development"),
            ("JWT_ISSUER", "custom-iss"),
            ("JWT_AUDIENCE", "custom-aud"),
            ("JWT_EXPIRATION_MINUTES", "120"),
            ("EventBus__ChannelCapacity", "256"),
            ("EventBus__MaxDeliveryAttempts", "5"),
            ("EventBus__InitialRetryDelayMs", "25"),
            ("EventBus__Transport", "RabbitMq"),
            (
                "EventBus__RabbitMq__ConnectionString",
                "amqp://u:p@rabbit:5672/%2f",
            ),
            ("EventBus__ConsumerConcurrency", "8"),
            ("Outbox__Workers", "2"),
            ("Outbox__MaxAttempts", "4"),
            ("Outbox__RetryDelaySeconds", "0"),
            ("RateLimiting__AuthPermitLimit", "5"),
            ("OTEL_SERVICE_NAME", "ModularMonolith.Test"),
            ("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318"),
            ("Cors__AllowedOrigins__0", "https://console.example.com"),
        ]))
        .expect("custom config valid");

        assert_eq!(custom_cfg.port, 9090);
        assert!(!custom_cfg.apply_migrations);
        assert!(!custom_cfg.seed_demo_data);
        assert!(!custom_cfg.expose_demo_personas);
        assert_eq!(custom_cfg.auth_config.jwt_issuer, "custom-iss");
        assert_eq!(custom_cfg.auth_config.jwt_expiration_minutes, 120);
        assert_eq!(custom_cfg.event_bus.options.channel_capacity, 256);
        assert_eq!(custom_cfg.event_bus.options.max_delivery_attempts, 5);
        assert_eq!(custom_cfg.event_bus.options.initial_retry_delay_ms, 25);
        assert_eq!(custom_cfg.event_bus.transport, EventBusTransport::RabbitMq);
        assert_eq!(
            custom_cfg.event_bus.rabbitmq.connection_string,
            "amqp://u:p@rabbit:5672/%2f"
        );
        assert_eq!(custom_cfg.event_bus.options.consumer_concurrency, 8);
        assert_eq!(custom_cfg.event_bus.rabbitmq.exchange, "integration-events");
        assert_eq!(custom_cfg.outbox.workers, 2);
        assert_eq!(custom_cfg.outbox.max_attempts, 4);
        assert_eq!(custom_cfg.outbox.retry_delay_seconds, 0);
        assert_eq!(custom_cfg.auth_rate_limit_permits, 5);
        assert_eq!(
            custom_cfg.allowed_origins,
            vec!["https://console.example.com"]
        );
    }

    #[test]
    fn worker_and_consumer_counts_below_one_mean_one() {
        let counts = |workers: &str, concurrency: &str| {
            let cfg = AppConfig::from_lookup(map_lookup(&[
                ("ASPNETCORE_ENVIRONMENT", "Development"),
                ("Outbox__Workers", workers),
                ("EventBus__ConsumerConcurrency", concurrency),
            ]))
            .expect("valid config");
            (
                cfg.outbox.workers,
                cfg.event_bus.options.consumer_concurrency,
            )
        };
        assert_eq!(counts("0", "-3"), (1, 1));
        assert_eq!(counts("1", "16"), (1, 16));
        assert_eq!(counts("many", ""), (4, 4));
    }

    #[test]
    fn app_config_validates_jwt_secret_length_and_oidc_authority() {
        let short_secret = AppConfig::from_lookup(map_lookup(&[
            ("JWT_SECRET_KEY", "too-short"),
            ("DATABASE_APPLY_MIGRATIONS", "yes"),
            ("DATABASE_SEED_DEMO_DATA", "no"),
            ("PORT", "not-a-number"),
        ]));
        assert!(short_secret.is_err());

        let missing_oidc_auth = AppConfig::from_lookup(map_lookup(&[("AUTH_MODE", "Oidc")]));
        assert!(missing_oidc_auth.is_err());

        let valid_oidc = AppConfig::from_lookup(map_lookup(&[
            ("AUTH_MODE", "Oidc"),
            ("AUTH_OIDC_AUTHORITY", "https://idp.example.com"),
            ("AUTH_OIDC_AUDIENCE", "modular-monolith-api"),
            ("Authentication__Oidc__AutoProvisionUsers", "maybe"),
        ]))
        .expect("valid OIDC config");
        assert!(valid_oidc.auth_config.is_oidc_mode());
        assert!(valid_oidc.auth_config.oidc_auto_provision_users);
        assert!(valid_oidc.auth_config.oidc_require_https_metadata);
    }

    #[test]
    fn app_config_rejects_unknown_transport_and_bad_limits() {
        let dev = ("APP_ENV", "Development");
        assert!(
            AppConfig::from_lookup(map_lookup(&[dev, ("EventBus__Transport", "Kafka")])).is_err()
        );
        assert!(
            AppConfig::from_lookup(map_lookup(&[dev, ("RateLimiting__AuthPermitLimit", "0")]))
                .is_err()
        );
        assert!(AppConfig::from_lookup(map_lookup(&[dev, ("Outbox__MaxAttempts", "0")])).is_err());
        assert!(AppConfig::from_lookup(map_lookup(&[
            dev,
            ("ForwardedHeaders__TrustedProxies", "10.0.0.0/99")
        ]))
        .is_err());
        let cfg = AppConfig::from_lookup(map_lookup(&[
            dev,
            ("ForwardedHeaders__TrustedProxies", "10.0.0.0/8"),
            ("Outbox__RetentionDays", "0"),
        ]))
        .expect("valid config");
        assert_eq!(cfg.outbox.retention_days, 0);
    }

    #[test]
    fn app_config_from_env_uses_valid_defaults_in_development() {
        let cfg = AppConfig::from_lookup(map_lookup(&[("APP_ENV", "Development")]))
            .expect("env config valid");
        assert!(cfg.port > 0);
    }
}
