//! Authentication: Argon2id passwords, HS512 local JWTs, OIDC JWKS verification and the permission cache.

use std::collections::HashMap;
use std::fmt::Write;
use std::sync::{LazyLock, RwLock};
use std::time::{Duration, Instant};

use argon2::{
    Algorithm as Argon2Algorithm, Argon2, Params, PasswordHash, PasswordHasher, PasswordVerifier,
    Version,
};
use chrono::Utc;
use jsonwebtoken::jwk::JwkSet;
use jsonwebtoken::{
    decode, decode_header, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation,
};
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::domain::{AppError, AppResult};

/// Cache key for a user's resolved permissions; changing a role evicts it.
pub fn permissions_cache_key(identity_id: &str) -> String {
    format!("auth:permissions:{identity_id}")
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionsResponse {
    pub user_id: Uuid,
    pub permissions: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalIdentityInfo {
    pub identity_id: String,
    pub email: String,
    pub first_name: String,
    pub last_name: String,
}

pub fn external_identity_key(issuer: &str, subject: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(issuer.as_bytes());
    hash.update([0]);
    hash.update(subject.as_bytes());
    let mut key = String::from("oidc:");
    for byte in hash.finalize() {
        write!(key, "{byte:02x}").expect("writing into a String cannot fail");
    }
    key
}

struct CacheEntry {
    value: serde_json::Value,
    expires_at: Instant,
}

/// Process-local TTL cache for resolved permissions.
#[derive(Default)]
pub struct InMemoryCache {
    entries: RwLock<HashMap<String, CacheEntry>>,
}

impl InMemoryCache {
    pub fn get_json(&self, key: &str) -> Option<serde_json::Value> {
        let now = Instant::now();
        if let Ok(guard) = self.entries.read() {
            if let Some(entry) = guard.get(key) {
                if entry.expires_at > now {
                    return Some(entry.value.clone());
                }
            }
        }
        None
    }

    pub fn set_json(&self, key: &str, value: serde_json::Value, ttl: Duration) {
        if let Ok(mut guard) = self.entries.write() {
            guard.insert(
                key.to_string(),
                CacheEntry {
                    value,
                    expires_at: Instant::now() + ttl,
                },
            );
        }
    }

    pub fn remove(&self, key: &str) {
        if let Ok(mut guard) = self.entries.write() {
            guard.remove(key);
        }
    }
}

const ARGON2_SALT_SIZE: usize = 16;
const ARGON2_HASH_SIZE: usize = 32;
const ARGON2_MEMORY_KIB: u32 = 19_456;
const ARGON2_ITERATIONS: u32 = 2;
const ARGON2_PARALLELISM: u32 = 1;

pub fn hash_password(password: &str) -> String {
    let mut salt = [0u8; ARGON2_SALT_SIZE];
    rand::rng().fill_bytes(&mut salt);
    hash_password_with_salt(password, &salt)
}

pub fn hash_password_with_salt(password: &str, salt: &[u8]) -> String {
    let params = Params::new(
        ARGON2_MEMORY_KIB,
        ARGON2_ITERATIONS,
        ARGON2_PARALLELISM,
        Some(ARGON2_HASH_SIZE),
    )
    .expect("valid Argon2id parameters");
    let argon2 = Argon2::new(Argon2Algorithm::Argon2id, Version::V0x13, params);
    argon2
        .hash_password_with_salt(password.as_bytes(), salt)
        .expect("Argon2id password hashing must succeed")
        .to_string()
}

/// Verifies an Argon2id PHC string. Anything else (including other algorithms) is rejected.
pub fn verify_password(password: &str, encoded_hash: &str) -> bool {
    let Ok(parsed) = PasswordHash::new(encoded_hash) else {
        return false;
    };
    if parsed.algorithm != Argon2Algorithm::Argon2id.ident() {
        return false;
    }
    if parsed.version != Some(Version::V0x13 as u32) {
        return false;
    }
    let Some(m) = parsed.params.get("m").and_then(|v| v.decimal().ok()) else {
        return false;
    };
    let Some(t) = parsed.params.get("t").and_then(|v| v.decimal().ok()) else {
        return false;
    };
    let Some(p) = parsed.params.get("p").and_then(|v| v.decimal().ok()) else {
        return false;
    };
    if !(8..=524_288).contains(&m) || !(1..=32).contains(&t) || !(1..=16).contains(&p) {
        return false;
    }
    Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok()
}

/// One Argon2id run per core at a time: each needs 19 MiB and a core for tens of milliseconds, so a
/// burst of sign-ins queues here instead of allocating all at once.
static PASSWORD_WORK: LazyLock<Semaphore> = LazyLock::new(|| {
    Semaphore::new(std::thread::available_parallelism().map_or(1, std::num::NonZero::get))
});

/// Runs Argon2id on the blocking pool. On an async worker thread it would stall every request that
/// worker serves, and the whole runtime while that worker is the one polling the sockets.
async fn run_password_work<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> T {
    let _permit = PASSWORD_WORK
        .acquire()
        .await
        .expect("the password semaphore is never closed");
    match tokio::task::spawn_blocking(work).await {
        Ok(value) => value,
        Err(error) => std::panic::resume_unwind(error.into_panic()),
    }
}

/// [`hash_password`] for async callers.
pub async fn hash_password_async(password: String) -> String {
    run_password_work(move || hash_password(&password)).await
}

/// [`verify_password`] for async callers.
pub async fn verify_password_async(password: String, encoded_hash: String) -> bool {
    run_password_work(move || verify_password(&password, &encoded_hash)).await
}

pub fn is_known_insecure_jwt_secret(secret: &str) -> bool {
    let lower = secret.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower.starts_with("modular-monolith-local-development-jwt-signing-key")
        || lower.starts_with("replace-with-")
        || lower.contains("change-in-production")
}

#[derive(Debug, Clone)]
pub struct AuthConfig {
    pub mode: String,
    pub oidc_authority: Option<String>,
    pub oidc_audience: Option<String>,
    pub oidc_metadata_address: Option<String>,
    pub oidc_require_https_metadata: bool,
    pub oidc_auto_provision_users: bool,
    pub jwt_issuer: String,
    pub jwt_audience: String,
    pub jwt_secret_key: String,
    pub jwt_expiration_minutes: i64,
}

impl AuthConfig {
    pub fn is_oidc_mode(&self) -> bool {
        self.mode.eq_ignore_ascii_case("Oidc")
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nameid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub given_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub family_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default)]
    pub jti: String,
    pub iss: String,
    #[serde(default)]
    pub aud: serde_json::Value,
    #[serde(default)]
    pub iat: usize,
    pub exp: usize,
    #[serde(default)]
    pub roles: Vec<String>,
}

pub fn issue_hs512_jwt(
    config: &AuthConfig,
    user_id: Uuid,
    identity_id: &str,
    email: &str,
    roles: &[String],
) -> AppResult<String> {
    let now = Utc::now().timestamp().max(0) as usize;
    let exp = now + (config.jwt_expiration_minutes.max(1) as usize) * 60;
    let claims = JwtClaims {
        sub: user_id.to_string(),
        uid: Some(user_id.to_string()),
        nameid: Some(identity_id.to_string()),
        email: Some(email.to_string()),
        given_name: None,
        family_name: None,
        name: None,
        jti: Uuid::new_v4().to_string(),
        iss: config.jwt_issuer.clone(),
        aud: serde_json::Value::String(config.jwt_audience.clone()),
        iat: now,
        exp,
        roles: roles.to_vec(),
    };
    encode(
        &Header::new(Algorithm::HS512),
        &claims,
        &EncodingKey::from_secret(config.jwt_secret_key.as_bytes())
            .map_err(|e| AppError::failure("Auth.TokenIssueFailed", e.to_string()))?,
    )
    .map_err(|e| AppError::failure("Auth.TokenIssueFailed", e.to_string()))
}

pub fn verify_hs512_jwt(config: &AuthConfig, token: &str) -> Result<JwtClaims, String> {
    let mut validation = Validation::new(Algorithm::HS512);
    validation.leeway = 30;
    validation.validate_exp = true;
    validation.validate_nbf = true;
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    validation.set_issuer(&[&config.jwt_issuer]);
    validation.set_audience(&[&config.jwt_audience]);

    decode::<JwtClaims>(
        token,
        &DecodingKey::from_secret(config.jwt_secret_key.as_bytes()).map_err(|e| e.to_string())?,
        &validation,
    )
    .map(|data| data.claims)
    .map_err(|e| e.to_string())
}

#[derive(Debug, Deserialize)]
struct OidcDiscoveryDocument {
    issuer: String,
    jwks_uri: String,
}

struct CachedOidcJwks {
    issuer: String,
    jwks: JwkSet,
    expires_at: Instant,
}

/// How long a fetched key set is trusted before it is fetched again.
const OIDC_JWKS_CACHE_TTL: Duration = Duration::from_secs(300);
/// The least time between two fetches of the IdP metadata, whatever the tokens ask for: a token
/// with an unknown `kid` cannot make every request call the IdP.
const OIDC_MIN_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

pub struct OidcJwtVerifier {
    authority: String,
    audience: Option<String>,
    metadata_address: Option<String>,
    require_https_metadata: bool,
    http: reqwest::Client,
    cache: tokio::sync::RwLock<Option<CachedOidcJwks>>,
    /// Held while fetching, so concurrent misses share one fetch; holds the last attempt's time.
    refresh: tokio::sync::Mutex<Option<Instant>>,
    min_refresh_interval: Duration,
}

impl OidcJwtVerifier {
    pub fn new(authority: String, audience: Option<String>, require_https_metadata: bool) -> Self {
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        Self {
            authority: authority.trim().trim_end_matches('/').to_string(),
            audience: audience.filter(|a| !a.trim().is_empty()),
            metadata_address: None,
            require_https_metadata,
            http,
            cache: tokio::sync::RwLock::new(None),
            refresh: tokio::sync::Mutex::new(None),
            min_refresh_interval: OIDC_MIN_REFRESH_INTERVAL,
        }
    }

    pub fn with_metadata_address(mut self, metadata_address: Option<String>) -> Self {
        self.metadata_address = metadata_address
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self
    }

    pub async fn verify_token(&self, token: &str) -> Result<JwtClaims, String> {
        let header = decode_header(token).map_err(|e| format!("Invalid JWT header: {e}"))?;
        let allowed_algs = [
            Algorithm::RS256,
            Algorithm::RS384,
            Algorithm::RS512,
            Algorithm::PS256,
            Algorithm::PS384,
            Algorithm::PS512,
            Algorithm::ES256,
            Algorithm::ES384,
            Algorithm::EdDSA,
        ];
        if !allowed_algs.contains(&header.alg) {
            return Err(format!(
                "Disallowed OIDC signing algorithm '{:?}' (asymmetric JWKS required).",
                header.alg
            ));
        }

        let (issuer, jwk) = self.resolve_jwk(header.kid.as_deref()).await?;
        let decoding_key =
            DecodingKey::from_jwk(&jwk).map_err(|e| format!("Invalid JWK key: {e}"))?;

        let mut validation = Validation::new(header.alg);
        validation.leeway = 30;
        validation.validate_exp = true;
        validation.validate_nbf = true;
        validation.set_issuer(&[&issuer]);
        let aud = self.audience.as_ref().ok_or("Missing OIDC audience")?;
        validation.set_audience(&[aud]);
        validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);

        decode::<JwtClaims>(token, &decoding_key, &validation)
            .map(|data| data.claims)
            .map_err(|e| format!("OIDC JWT verification failed: {e}"))
    }

    async fn resolve_jwk(
        &self,
        kid: Option<&str>,
    ) -> Result<(String, jsonwebtoken::jwk::Jwk), String> {
        if let Some(found) = self.find_in_cache(kid, false).await {
            return Ok(found);
        }

        let mut last_attempt = self.refresh.lock().await;
        // Another request may have refreshed the key set while this one waited for the lock.
        if let Some(found) = self.find_in_cache(kid, false).await {
            return Ok(found);
        }
        let throttled = last_attempt.is_some_and(|at| at.elapsed() < self.min_refresh_interval);
        let fetch_error = if throttled {
            None
        } else {
            *last_attempt = Some(Instant::now());
            match self.fetch_discovery_and_jwks().await {
                Ok(refreshed) => {
                    *self.cache.write().await = Some(refreshed);
                    None
                }
                Err(error) => Some(error),
            }
        };
        drop(last_attempt);

        // After a failed or skipped fetch the last key set that loaded is still served.
        match self.find_in_cache(kid, true).await {
            Some(found) => Ok(found),
            None => Err(fetch_error
                .unwrap_or_else(|| "Matching JWK not found in OIDC JWKS document.".to_string())),
        }
    }

    async fn find_in_cache(
        &self,
        kid: Option<&str>,
        allow_expired: bool,
    ) -> Option<(String, jsonwebtoken::jwk::Jwk)> {
        let guard = self.cache.read().await;
        let cached = guard.as_ref()?;
        if !allow_expired && cached.expires_at <= Instant::now() {
            return None;
        }
        select_jwk(&cached.jwks, kid).map(|k| (cached.issuer.clone(), k))
    }

    async fn fetch_discovery_and_jwks(&self) -> Result<CachedOidcJwks, String> {
        if self.authority.is_empty() {
            return Err("OIDC authority is not configured.".to_string());
        }
        if self.require_https_metadata
            && !self.authority.to_ascii_lowercase().starts_with("https://")
        {
            return Err(
                "OIDC authority must use HTTPS when RequireHttpsMetadata is enabled.".to_string(),
            );
        }

        let discovery_url = match &self.metadata_address {
            Some(addr) => addr.clone(),
            None => format!("{}/.well-known/openid-configuration", self.authority),
        };
        if self.require_https_metadata
            && !discovery_url.to_ascii_lowercase().starts_with("https://")
        {
            return Err(
                "OIDC metadata URL must use HTTPS when RequireHttpsMetadata is enabled."
                    .to_string(),
            );
        }

        let discovery: OidcDiscoveryDocument = self
            .http
            .get(&discovery_url)
            .send()
            .await
            .map_err(|e| format!("OIDC discovery request failed: {e}"))?
            .error_for_status()
            .map_err(|e| format!("OIDC discovery returned error status: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Invalid OIDC discovery JSON: {e}"))?;

        if self.require_https_metadata
            && !discovery
                .jwks_uri
                .to_ascii_lowercase()
                .starts_with("https://")
        {
            return Err(
                "OIDC jwks_uri must use HTTPS when RequireHttpsMetadata is enabled.".to_string(),
            );
        }

        let jwks: JwkSet = self
            .http
            .get(&discovery.jwks_uri)
            .send()
            .await
            .map_err(|e| format!("OIDC JWKS request failed: {e}"))?
            .error_for_status()
            .map_err(|e| format!("OIDC JWKS returned error status: {e}"))?
            .json()
            .await
            .map_err(|e| format!("Invalid OIDC JWKS JSON: {e}"))?;

        Ok(CachedOidcJwks {
            issuer: discovery.issuer,
            jwks,
            expires_at: Instant::now() + OIDC_JWKS_CACHE_TTL,
        })
    }
}

fn select_jwk(jwks: &JwkSet, kid: Option<&str>) -> Option<jsonwebtoken::jwk::Jwk> {
    if let Some(target_kid) = kid {
        return jwks.find(target_kid).cloned();
    }
    if jwks.keys.len() == 1 {
        return jwks.keys.first().cloned();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_identity_keys_bind_the_verified_issuer_to_the_subject() {
        let key = external_identity_key("https://identity.example", "subject");
        assert_eq!(
            key,
            "oidc:4df92be163a5ed55425716fd4944d9a75cf3a401f9205417738c0fbb9b59e95b"
        );
        assert_ne!(
            key,
            external_identity_key("https://other.example", "subject")
        );
    }

    #[test]
    fn argon2id_phc_matches_canonical_cross_runtime_vectors() {
        let salt = hex::decode("000102030405060708090A0B0C0D0E0F").expect("valid salt hex");
        let encoded = hash_password_with_salt("Demo!Admin123", &salt);
        assert_eq!(
            encoded,
            "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"
        );
        assert!(verify_password("Demo!Admin123", &encoded));
        assert!(!verify_password("WrongPassword!", &encoded));

        // PBKDF2 hashes from older templates are no longer accepted.
        assert!(!verify_password(
            "Demo!Admin123",
            "052FA53CFC3153F254681FEAA8AD99823A64DF0C897AA211AC06E8236D1A56BF-000102030405060708090A0B0C0D0E0F"
        ));

        assert!(!verify_password("Demo!Admin123", "$argon2id$v=18$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"));
        assert!(!verify_password("Demo!Admin123", "$argon2id$v=19$m=4,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"));
        assert!(!verify_password("Demo!Admin123", "$argon2id$invalid"));
    }

    #[test]
    fn hs512_jwt_roundtrip_and_secret_validation_succeed() {
        let cfg = AuthConfig {
            mode: "LocalJwt".into(),
            oidc_authority: None,
            oidc_audience: None,
            oidc_metadata_address: None,
            oidc_require_https_metadata: true,
            oidc_auto_provision_users: true,
            jwt_issuer: "modular-monolith-api".into(),
            jwt_audience: "modular-monolith-web".into(),
            jwt_secret_key: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef-test"
                .into(),
            jwt_expiration_minutes: 60,
        };
        let uid = Uuid::now_v7();
        let token = issue_hs512_jwt(
            &cfg,
            uid,
            &uid.to_string(),
            "admin@example.com",
            &["Admin".to_string()],
        )
        .expect("token issued");
        let claims = verify_hs512_jwt(&cfg, &token).expect("token verified");
        assert_eq!(claims.sub, uid.to_string());
        assert_eq!(claims.uid.as_deref(), Some(uid.to_string().as_str()));
        assert_eq!(claims.email.as_deref(), Some("admin@example.com"));
        assert!(!cfg.is_oidc_mode());
        assert!(verify_hs512_jwt(&cfg, "not.a.valid.jwt").is_err());

        assert!(is_known_insecure_jwt_secret(
            "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
        ));
        assert!(is_known_insecure_jwt_secret("replace-with-random-key"));
        assert!(!is_known_insecure_jwt_secret(&cfg.jwt_secret_key));

        let oidc_cfg = AuthConfig {
            mode: "Oidc".into(),
            ..cfg
        };
        assert!(oidc_cfg.is_oidc_mode());
    }

    #[tokio::test]
    async fn cache_expires_entries_and_passwords_hash_with_random_salts() {
        let cache = InMemoryCache::default();
        assert!(cache.get_json("missing").is_none());
        cache.set_json(
            "k1",
            serde_json::json!({"ok": true}),
            Duration::from_secs(10),
        );
        assert_eq!(cache.get_json("k1").unwrap()["ok"], true);
        cache.remove("k1");
        assert!(cache.get_json("k1").is_none());
        cache.set_json("exp", serde_json::json!(1), Duration::from_millis(1));
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(cache.get_json("exp").is_none());
        assert_eq!(permissions_cache_key("abc"), "auth:permissions:abc");

        let random_hash = hash_password("MySecret!123");
        assert!(random_hash.starts_with("$argon2id$v=19$m=19456,t=2,p=1$"));
        assert!(verify_password("MySecret!123", &random_hash));
        assert_ne!(random_hash, hash_password("MySecret!123"));
        assert!(!verify_password("MySecret!123", "no-dash"));

        let async_hash = hash_password_async("MySecret!123".to_string()).await;
        assert!(verify_password_async("MySecret!123".to_string(), async_hash.clone()).await);
        assert!(!verify_password_async("Wrong!123".to_string(), async_hash).await);
    }

    #[tokio::test]
    async fn oidc_discovery_and_jwks_failures_are_reported() {
        use axum::routing::get;

        async fn verifier_error(verifier: &OidcJwtVerifier) -> String {
            match verifier.fetch_discovery_and_jwks().await {
                Ok(_) => panic!("expected the OIDC metadata fetch to fail"),
                Err(e) => e,
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let discovery = |jwks_uri: String| {
            move || {
                let jwks_uri = jwks_uri.clone();
                async move {
                    axum::Json(
                        serde_json::json!({"issuer": "https://idp.example", "jwks_uri": jwks_uri}),
                    )
                }
            }
        };
        let app = axum::Router::new()
            .route(
                "/down/.well-known/openid-configuration",
                get(|| async { axum::http::StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .route(
                "/garbage/.well-known/openid-configuration",
                get(|| async { "not json" }),
            )
            .route(
                "/unreachable/.well-known/openid-configuration",
                get(discovery("http://127.0.0.1:1/jwks".into())),
            )
            .route(
                "/jwks-down/.well-known/openid-configuration",
                get(discovery(format!("{base}/down/jwks"))),
            )
            .route(
                "/jwks-garbage/.well-known/openid-configuration",
                get(discovery(format!("{base}/garbage/jwks"))),
            )
            .route(
                "/empty/.well-known/openid-configuration",
                get(discovery(format!("{base}/empty/jwks"))),
            )
            .route(
                "/down/jwks",
                get(|| async { axum::http::StatusCode::INTERNAL_SERVER_ERROR }),
            )
            .route("/garbage/jwks", get(|| async { "not json" }))
            .route(
                "/empty/jwks",
                get(|| async { axum::Json(serde_json::json!({"keys": []})) }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let plain = |path: &str| OidcJwtVerifier::new(format!("{base}{path}"), None, false);

        let empty_authority = OidcJwtVerifier::new("  ".into(), None, false);
        assert!(verifier_error(&empty_authority)
            .await
            .contains("not configured"));
        let http_authority = OidcJwtVerifier::new(base.clone(), None, true);
        assert!(verifier_error(&http_authority)
            .await
            .contains("authority must use HTTPS"));
        let http_metadata = OidcJwtVerifier::new("https://idp.example".into(), None, true)
            .with_metadata_address(Some(format!(
                "{base}/empty/.well-known/openid-configuration"
            )));
        assert!(verifier_error(&http_metadata)
            .await
            .contains("metadata URL must use HTTPS"));

        let unreachable = OidcJwtVerifier::new("http://127.0.0.1:1".into(), None, false);
        assert!(verifier_error(&unreachable)
            .await
            .contains("discovery request failed"));
        assert!(verifier_error(&plain("/down"))
            .await
            .contains("discovery returned error status"));
        assert!(verifier_error(&plain("/garbage"))
            .await
            .contains("Invalid OIDC discovery JSON"));
        assert!(verifier_error(&plain("/unreachable"))
            .await
            .contains("JWKS request failed"));
        assert!(verifier_error(&plain("/jwks-down"))
            .await
            .contains("JWKS returned error status"));
        assert!(verifier_error(&plain("/jwks-garbage"))
            .await
            .contains("Invalid OIDC JWKS JSON"));

        // An empty key set loads, but no key matches, with or without a key id.
        let empty = plain("/empty");
        assert!(empty.resolve_jwk(Some("missing")).await.is_err());
        assert!(empty.resolve_jwk(None).await.is_err());
    }

    #[tokio::test]
    async fn oidc_key_refresh_is_single_flight_throttled_and_keeps_the_last_good_key_set() {
        use axum::routing::get;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::Arc;

        let fetches = Arc::new(AtomicUsize::new(0));
        let failing = Arc::new(AtomicBool::new(false));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let jwks_uri = format!("{base}/jwks");
        let app = axum::Router::new()
            .route(
                "/.well-known/openid-configuration",
                get({
                    let (fetches, failing) = (Arc::clone(&fetches), Arc::clone(&failing));
                    move || {
                        let jwks_uri = jwks_uri.clone();
                        fetches.fetch_add(1, Ordering::SeqCst);
                        let failing = failing.load(Ordering::SeqCst);
                        async move {
                            // Slow enough that concurrent misses overlap.
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            if failing {
                                return Err(axum::http::StatusCode::SERVICE_UNAVAILABLE);
                            }
                            Ok(axum::Json(serde_json::json!({
                                "issuer": "https://idp.example",
                                "jwks_uri": jwks_uri,
                            })))
                        }
                    }
                }),
            )
            .route(
                "/jwks",
                get(|| async {
                    axum::Json(serde_json::json!({"keys": [{
                        "kty": "OKP",
                        "crv": "Ed25519",
                        "use": "sig",
                        "alg": "EdDSA",
                        "kid": "key-1",
                        "x": "FDwq2BnohGOnWQThvyMHIuWySJE6O6mqMNMU58Hjm9I",
                    }]}))
                }),
            );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let verifier = Arc::new(OidcJwtVerifier::new(base, None, false));

        // Concurrent misses on an empty cache share one fetch.
        let lookups: Vec<_> = (0..8)
            .map(|_| {
                let verifier = Arc::clone(&verifier);
                tokio::spawn(async move { verifier.resolve_jwk(Some("key-1")).await })
            })
            .collect();
        for lookup in lookups {
            assert!(lookup.await.unwrap().is_ok());
        }
        assert_eq!(fetches.load(Ordering::SeqCst), 1);

        // Unknown key ids inside the minimum interval do not call the IdP again.
        for _ in 0..5 {
            assert!(verifier.resolve_jwk(Some("unknown")).await.is_err());
        }
        assert_eq!(fetches.load(Ordering::SeqCst), 1);

        // Expired cache, failing IdP: the refresh is attempted and the last good key set served.
        let mut verifier = Arc::into_inner(verifier).expect("sole owner");
        verifier.min_refresh_interval = Duration::ZERO;
        if let Some(cached) = verifier.cache.write().await.as_mut() {
            cached.expires_at = Instant::now();
        }
        failing.store(true, Ordering::SeqCst);
        let (issuer, jwk) = verifier
            .resolve_jwk(Some("key-1"))
            .await
            .expect("stale key");
        assert_eq!(issuer, "https://idp.example");
        assert_eq!(jwk.common.key_id.as_deref(), Some("key-1"));
        assert_eq!(fetches.load(Ordering::SeqCst), 2);
        let error = verifier.resolve_jwk(Some("unknown")).await.unwrap_err();
        assert!(error.contains("discovery returned error status"), "{error}");
    }
}
