//! HTTP edge: auth guards, ProblemDetails, JSON extractors, rate limiting and route-recording routing.

use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{ConnectInfo, FromRequest, Path, Request, State};
use axum::handler::Handler;
use axum::http::{header, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{self, MethodRouter};
use axum::{Json, Router};

use crate::domain::{AppError, ErrorType, ValidationIssue};
use serde::de::DeserializeOwned;
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub enum AuthOutcome {
    Anonymous,
    InvalidToken,
    Authenticated(AuthenticatedPrincipal),
}

#[derive(Debug, Clone)]
pub struct AuthenticatedPrincipal {
    pub user_id: Uuid,
    pub identity_id: String,
    pub email: Option<String>,
    pub permissions: HashSet<String>,
}

impl AuthenticatedPrincipal {
    pub fn has_permission(&self, perm: &str) -> bool {
        self.permissions.contains(perm)
    }
}

pub fn require_authenticated(
    outcome: Option<&AuthOutcome>,
) -> Result<&AuthenticatedPrincipal, Response> {
    match outcome {
        Some(AuthOutcome::Authenticated(principal)) => Ok(principal),
        _ => Err(StatusCode::UNAUTHORIZED.into_response()),
    }
}

pub fn require_permission<'a>(
    outcome: Option<&'a AuthOutcome>,
    permission: &str,
) -> Result<&'a AuthenticatedPrincipal, Response> {
    let principal = require_authenticated(outcome)?;
    if !principal.has_permission(permission) {
        return Err(StatusCode::FORBIDDEN.into_response());
    }
    Ok(principal)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProblemDetailsPayload {
    #[serde(rename = "type")]
    pub problem_type: &'static str,
    pub title: String,
    pub status: u16,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<ValidationIssue>>,
}

pub fn api_problem(error: AppError) -> Response {
    let (status, problem_type, title, detail, errors) = match error.error_type {
        ErrorType::Validation => (
            StatusCode::BAD_REQUEST,
            "https://tools.ietf.org/html/rfc7231#section-6.5.1",
            error.code,
            error.description,
            Some(error.validation_errors),
        ),
        ErrorType::Problem => (
            StatusCode::BAD_REQUEST,
            "https://tools.ietf.org/html/rfc7231#section-6.5.1",
            error.code,
            error.description,
            None,
        ),
        ErrorType::NotFound => (
            StatusCode::NOT_FOUND,
            "https://tools.ietf.org/html/rfc7231#section-6.5.4",
            error.code,
            error.description,
            None,
        ),
        ErrorType::Conflict => (
            StatusCode::CONFLICT,
            "https://tools.ietf.org/html/rfc7231#section-6.5.8",
            error.code,
            error.description,
            None,
        ),
        ErrorType::Failure => (
            StatusCode::INTERNAL_SERVER_ERROR,
            "https://tools.ietf.org/html/rfc7231#section-6.6.1",
            "Server failure".to_string(),
            "An unexpected error occurred.".to_string(),
            None,
        ),
    };

    let payload = ProblemDetailsPayload {
        problem_type,
        title,
        status: status.as_u16(),
        detail,
        errors,
    };

    (
        status,
        [(header::CONTENT_TYPE, "application/problem+json")],
        Json(payload),
    )
        .into_response()
}

pub struct ApiJson<T>(pub T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|e| api_problem(AppError::single_validation("Request.Body", e.to_string())))?;

        serde_json::from_slice::<T>(&bytes)
            .map(ApiJson)
            .map_err(|e| {
                api_problem(AppError::single_validation(
                    "Request.InvalidJson",
                    format!("Invalid JSON payload: {e}"),
                ))
            })
    }
}

pub struct OptionalJson<T>(pub Option<T>);

impl<S, T> FromRequest<S> for OptionalJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = Response;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let bytes = Bytes::from_request(req, state)
            .await
            .map_err(|e| api_problem(AppError::single_validation("Request.Body", e.to_string())))?;

        if bytes.is_empty() || bytes.iter().all(|b| b.is_ascii_whitespace()) {
            return Ok(OptionalJson(None));
        }

        if bytes.as_ref() == b"null" {
            return Ok(OptionalJson(None));
        }

        serde_json::from_slice::<T>(&bytes)
            .map(|v| OptionalJson(Some(v)))
            .map_err(|e| {
                api_problem(AppError::single_validation(
                    "Request.InvalidJson",
                    format!("Invalid JSON payload: {e}"),
                ))
            })
    }
}

/// The 404 `General.NotFound` / 405 `General.MethodNotAllowed` body for an unknown route or method.
pub fn routing_problem(status: StatusCode) -> Response {
    let (title, detail, problem_type) = if status == StatusCode::METHOD_NOT_ALLOWED {
        (
            "General.MethodNotAllowed",
            "The HTTP method is not allowed for this resource.",
            "https://tools.ietf.org/html/rfc9110#section-15.5.6",
        )
    } else {
        (
            "General.NotFound",
            "The requested resource was not found.",
            "https://tools.ietf.org/html/rfc9110#section-15.5.5",
        )
    };
    let body = serde_json::json!({ "type": problem_type, "title": title, "status": status.as_u16(), "detail": detail });
    (
        status,
        [(axum::http::header::CONTENT_TYPE, "application/problem+json")],
        body.to_string(),
    )
        .into_response()
}

/// Spec 5.1: a JSON `null` for a string field means `""`. Use with `#[serde(default, deserialize_with = ...)]`.
pub fn null_as_empty<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(<Option<String> as serde::Deserialize>::deserialize(deserializer)?.unwrap_or_default())
}

pub fn parse_uuid_param(raw: &str, name: &str) -> Result<Uuid, Response> {
    Uuid::parse_str(raw).map_err(|_| {
        api_problem(AppError::not_found(
            "General.NotFound",
            format!("Identifier '{raw}' for '{name}' is not a valid UUID."),
        ))
    })
}

pub type RawIdPath = Path<String>;

// ---------------------------------------------------------------------------
// Rate limiting (anonymous login and register)
// ---------------------------------------------------------------------------

struct FixedWindow {
    start: Instant,
    count: u32,
}

/// An IP network: an address and how many leading bits must match.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct IpNetwork {
    address: IpAddr,
    prefix_len: u8,
}

impl IpNetwork {
    fn parse(entry: &str) -> Result<Self, String> {
        let invalid = || {
            format!(
                "ForwardedHeaders__TrustedProxies: '{entry}' is not an IP address or CIDR range"
            )
        };
        let (raw_address, raw_prefix) = match entry.split_once('/') {
            Some((a, p)) => (a, Some(p)),
            None => (entry, None),
        };
        let address = unmap(
            raw_address
                .trim()
                .parse::<IpAddr>()
                .map_err(|_| invalid())?,
        );
        let max_len = if address.is_ipv4() { 32 } else { 128 };
        let prefix_len = match raw_prefix {
            Some(p) => p.trim().parse::<u8>().map_err(|_| invalid())?,
            None => max_len,
        };
        if prefix_len > max_len {
            return Err(invalid());
        }
        Ok(Self {
            address,
            prefix_len,
        })
    }

    fn contains(&self, candidate: IpAddr) -> bool {
        match (self.address, unmap(candidate)) {
            (IpAddr::V4(net), IpAddr::V4(ip)) => prefix_matches(
                u128::from(u32::from(net)),
                u128::from(u32::from(ip)),
                self.prefix_len,
                32,
            ),
            (IpAddr::V6(net), IpAddr::V6(ip)) => {
                prefix_matches(u128::from(net), u128::from(ip), self.prefix_len, 128)
            }
            _ => false,
        }
    }
}

fn prefix_matches(network: u128, candidate: u128, prefix_len: u8, bits: u8) -> bool {
    let shift = u32::from(bits - prefix_len);
    shift >= u32::from(bits) || network.checked_shr(shift) == candidate.checked_shr(shift)
}

fn unmap(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(address, IpAddr::V4),
        IpAddr::V4(_) => address,
    }
}

/// Resolves the real client address behind the gateway. `X-Forwarded-For` is read only when the
/// connection comes from a trusted proxy, and entries are taken from the right until the first
/// untrusted one, so a client cannot choose its own address (and rate-limit bucket) by sending the
/// header itself.
#[derive(Debug, Clone)]
pub struct TrustedProxies {
    networks: Vec<IpNetwork>,
}

impl Default for TrustedProxies {
    fn default() -> Self {
        Self {
            networks: vec![
                IpNetwork {
                    address: IpAddr::V4(Ipv4Addr::LOCALHOST),
                    prefix_len: 8,
                },
                IpNetwork {
                    address: IpAddr::V6(Ipv6Addr::LOCALHOST),
                    prefix_len: 128,
                },
            ],
        }
    }
}

impl TrustedProxies {
    /// Reads comma-separated IPs or CIDR ranges; loopback is always trusted.
    pub fn parse(value: &str) -> Result<Self, String> {
        let mut proxies = Self::default();
        for entry in value.split(',').map(str::trim).filter(|e| !e.is_empty()) {
            proxies.networks.push(IpNetwork::parse(entry)?);
        }
        Ok(proxies)
    }

    fn trusts(&self, address: IpAddr) -> bool {
        self.networks.iter().any(|n| n.contains(address))
    }

    /// The address of the client that made the request.
    pub fn client_ip(&self, peer: IpAddr, headers: &axum::http::HeaderMap) -> IpAddr {
        let mut client = unmap(peer);
        if !self.trusts(client) {
            return client;
        }
        let hops: Vec<&str> = headers
            .get_all("x-forwarded-for")
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(','))
            .collect();
        for hop in hops.iter().rev() {
            let Ok(address) = hop.trim().parse::<IpAddr>() else {
                break;
            };
            client = unmap(address);
            if !self.trusts(client) {
                break;
            }
        }
        client
    }
}

/// A fixed-window limit per client IP. Over the limit, requests get `429` with `Retry-After`.
pub struct FixedWindowRateLimiter {
    permits: u32,
    window: Duration,
    windows: Mutex<HashMap<String, FixedWindow>>,
    trusted_proxies: TrustedProxies,
}

impl FixedWindowRateLimiter {
    pub fn new(permits: u32, window: Duration) -> Self {
        Self {
            permits: permits.max(1),
            window: window.max(Duration::from_secs(1)),
            windows: Mutex::new(HashMap::new()),
            trusted_proxies: TrustedProxies::default(),
        }
    }

    /// Keys clients by the address the trusted gateway saw, not the gateway's own address.
    #[must_use]
    pub fn with_trusted_proxies(mut self, trusted_proxies: TrustedProxies) -> Self {
        self.trusted_proxies = trusted_proxies;
        self
    }

    /// `Ok` when allowed, otherwise how long until the client's window resets.
    pub fn try_acquire(&self, key: &str, now: Instant) -> Result<(), Duration> {
        let Ok(mut windows) = self.windows.lock() else {
            return Ok(());
        };
        let expired = |w: &FixedWindow| now.duration_since(w.start) >= self.window;
        if windows.len() > 10_000 {
            windows.retain(|_, w| !expired(w));
        }
        match windows.get_mut(key) {
            Some(w) if !expired(w) => {
                if w.count >= self.permits {
                    return Err((w.start + self.window).saturating_duration_since(now));
                }
                w.count += 1;
                Ok(())
            }
            _ => {
                windows.insert(
                    key.to_string(),
                    FixedWindow {
                        start: now,
                        count: 1,
                    },
                );
                Ok(())
            }
        }
    }
}

/// Axum middleware: `route_layer(from_fn_with_state(limiter, rate_limit))`.
pub async fn rate_limit(
    State(limiter): State<Arc<FixedWindowRateLimiter>>,
    req: Request,
    next: Next,
) -> Response {
    let key = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map_or_else(
            || "unknown".to_string(),
            |c| {
                limiter
                    .trusted_proxies
                    .client_ip(c.0.ip(), req.headers())
                    .to_string()
            },
        );
    match limiter.try_acquire(&key, Instant::now()) {
        Ok(()) => next.run(req).await,
        Err(retry_after) => {
            let seconds = retry_after.as_secs() + u64::from(retry_after.subsec_nanos() > 0);
            (
                StatusCode::TOO_MANY_REQUESTS,
                [
                    (header::CONTENT_TYPE, "application/problem+json".to_string()),
                    (header::RETRY_AFTER, seconds.max(1).to_string()),
                ],
                Json(serde_json::json!({
                    "type": "https://tools.ietf.org/html/rfc6585#section-4",
                    "title": "Too many requests",
                    "status": 429,
                    "detail": "Too many attempts. Try again later."
                })),
            )
                .into_response()
        }
    }
}

// ---------------------------------------------------------------------------
// Routing that remembers its endpoints, so the OpenAPI document is generated, not hand-written
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiRoute {
    pub method: &'static str,
    pub path: String,
}

pub struct ApiRouter<S = ()> {
    router: Router<S>,
    routes: Vec<ApiRoute>,
}

impl<S: Clone + Send + Sync + 'static> Default for ApiRouter<S> {
    fn default() -> Self {
        Self::new()
    }
}

impl<S: Clone + Send + Sync + 'static> ApiRouter<S> {
    pub fn new() -> Self {
        Self {
            router: Router::new(),
            routes: Vec::new(),
        }
    }

    fn add(mut self, method: &'static str, path: &str, route: MethodRouter<S>) -> Self {
        self.router = self.router.route(path, route);
        self.routes.push(ApiRoute {
            method,
            path: path.to_string(),
        });
        self
    }

    pub fn get<H, T>(self, path: &str, handler: H) -> Self
    where
        H: Handler<T, S>,
        T: 'static,
    {
        self.add("GET", path, routing::get(handler))
    }

    pub fn post<H, T>(self, path: &str, handler: H) -> Self
    where
        H: Handler<T, S>,
        T: 'static,
    {
        self.add("POST", path, routing::post(handler))
    }

    pub fn put<H, T>(self, path: &str, handler: H) -> Self
    where
        H: Handler<T, S>,
        T: 'static,
    {
        self.add("PUT", path, routing::put(handler))
    }

    /// Transforms the routes added so far, for example `|r| r.route_layer(rate_limit_layer)`.
    pub fn map_router(mut self, f: impl FnOnce(Router<S>) -> Router<S>) -> Self {
        self.router = f(self.router);
        self
    }

    pub fn merge(mut self, other: ApiRouter<S>) -> Self {
        self.router = self.router.merge(other.router);
        self.routes.extend(other.routes);
        self
    }

    pub fn with_state<S2>(self, state: S) -> ApiRouter<S2>
    where
        S2: Clone + Send + Sync + 'static,
    {
        ApiRouter {
            router: self.router.with_state(state),
            routes: self.routes,
        }
    }

    pub fn routes(&self) -> &[ApiRoute] {
        &self.routes
    }

    pub fn into_router(self) -> Router<S> {
        self.router
    }
}

/// An OpenAPI 3 document listing every route, tagged by its module segment.
pub fn openapi_document(title: &str, version: &str, routes: &[ApiRoute]) -> serde_json::Value {
    let mut paths = serde_json::Map::new();
    for route in routes {
        let params: Vec<serde_json::Value> = route
            .path
            .split('/')
            .filter_map(|s| s.strip_prefix('{').and_then(|s| s.strip_suffix('}')))
            .map(|name| {
                serde_json::json!({
                    "name": name, "in": "path", "required": true, "schema": { "type": "string" }
                })
            })
            .collect();
        let mut op = serde_json::json!({
            "operationId": operation_id(route),
            "tags": [tag_for(&route.path)],
            "responses": { "200": { "description": "Success" } }
        });
        if !params.is_empty() {
            op["parameters"] = serde_json::Value::Array(params);
        }
        let item = paths
            .entry(route.path.clone())
            .or_insert_with(|| serde_json::json!({}));
        item[route.method.to_ascii_lowercase()] = op;
    }
    serde_json::json!({
        "openapi": "3.0.3",
        "info": { "title": title, "version": version },
        "paths": paths
    })
}

fn tag_for(path: &str) -> String {
    let mut segments = path.trim_matches('/').split('/');
    match (segments.next(), segments.next()) {
        (Some("api"), Some(module)) if !module.is_empty() => {
            let mut chars = module.chars();
            chars
                .next()
                .map(|c| c.to_ascii_uppercase().to_string() + chars.as_str())
                .unwrap_or_default()
        }
        _ => "System".to_string(),
    }
}

fn operation_id(route: &ApiRoute) -> String {
    let mut id = route.method.to_ascii_lowercase();
    for segment in route.path.split(['/', '-']).filter(|s| !s.is_empty()) {
        let segment = segment
            .strip_prefix('{')
            .and_then(|s| s.strip_suffix('}'))
            .map_or_else(|| segment.to_string(), |p| format!("by{p}"));
        let mut chars = segment.chars();
        if let Some(first) = chars.next() {
            id.push(first.to_ascii_uppercase());
            id.push_str(chars.as_str());
        }
    }
    id
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use serde::Deserialize;

    use super::*;

    #[derive(Debug, Deserialize, PartialEq)]
    struct SampleBody {
        name: String,
    }

    #[test]
    fn trusted_proxies_resolve_the_rightmost_untrusted_hop() {
        let proxies = TrustedProxies::parse(" 172.16.0.0/12, 10.1.2.3 ,, fd00::/8, 0.0.0.0/0 ")
            .expect("valid proxies");
        let narrow = TrustedProxies::parse(" 172.16.0.0/12, 10.1.2.3 ,, fd00::/8 ").unwrap();
        let cases = [
            (
                "172.18.0.5",
                "198.51.100.7, 203.0.113.9, 172.18.0.3",
                "203.0.113.9",
            ),
            ("127.0.0.1", "203.0.113.9", "203.0.113.9"),
            ("::ffff:172.18.0.5", "203.0.113.9", "203.0.113.9"),
            ("10.1.2.3", "10.1.2.3", "10.1.2.3"),
            ("198.51.100.1", "203.0.113.9", "198.51.100.1"),
            ("172.18.0.5", "", "172.18.0.5"),
            ("172.18.0.5", "not-an-ip, 203.0.113.9", "203.0.113.9"),
            ("172.18.0.5", "203.0.113.9, not-an-ip", "172.18.0.5"),
            ("fd00::1", "2001:db8::5", "2001:db8::5"),
        ];
        for (peer, forwarded, want) in cases {
            let mut headers = axum::http::HeaderMap::new();
            if !forwarded.is_empty() {
                headers.insert("x-forwarded-for", forwarded.parse().unwrap());
            }
            let got = narrow.client_ip(peer.parse().unwrap(), &headers);
            assert_eq!(
                got.to_string(),
                want,
                "peer {peer}, X-Forwarded-For {forwarded:?}"
            );
        }
        // A catch-all range trusts every hop, so the leftmost address wins.
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            "x-forwarded-for",
            "198.51.100.7, 203.0.113.9".parse().unwrap(),
        );
        let got = proxies.client_ip("172.18.0.5".parse().unwrap(), &headers);
        assert_eq!(got.to_string(), "198.51.100.7");
        // Only loopback is trusted by default.
        let got = TrustedProxies::default().client_ip("10.0.0.1".parse().unwrap(), &headers);
        assert_eq!(got.to_string(), "10.0.0.1");
        for bad in ["10.0.0.0/99", "not-an-ip", "10.0.0.0/x"] {
            assert!(
                TrustedProxies::parse(bad).is_err(),
                "expected {bad} to be rejected"
            );
        }
    }

    #[tokio::test]
    async fn rate_limit_keys_clients_by_the_forwarded_address_behind_a_trusted_proxy() {
        let limiter = Arc::new(
            FixedWindowRateLimiter::new(1, Duration::from_secs(60))
                .with_trusted_proxies(TrustedProxies::default()),
        );
        let app = Router::new()
            .route("/login", axum::routing::post(|| async { StatusCode::OK }))
            .route_layer(axum::middleware::from_fn_with_state(limiter, rate_limit));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/login", listener.local_addr().unwrap());
        tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        let client = reqwest::Client::new();
        let send = |ip: &'static str| client.post(&url).header("X-Forwarded-For", ip).send();
        assert_eq!(send("203.0.113.1").await.unwrap().status(), 200);
        assert_eq!(send("203.0.113.2").await.unwrap().status(), 200);
        assert_eq!(send("203.0.113.1").await.unwrap().status(), 429);
    }

    #[test]
    fn auth_guards_and_problem_details_and_uuid_parser_cover_all_branches() {
        let mut perms = HashSet::new();
        perms.insert("orders:read".to_string());
        let principal = AuthenticatedPrincipal {
            user_id: Uuid::now_v7(),
            identity_id: "id-1".into(),
            email: Some("a@b.io".into()),
            permissions: perms,
        };
        assert!(principal.has_permission("orders:read"));
        assert!(!principal.has_permission("orders:manage"));

        assert_eq!(
            require_authenticated(None).unwrap_err().status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            require_authenticated(Some(&AuthOutcome::Anonymous))
                .unwrap_err()
                .status(),
            StatusCode::UNAUTHORIZED
        );
        assert_eq!(
            require_authenticated(Some(&AuthOutcome::InvalidToken))
                .unwrap_err()
                .status(),
            StatusCode::UNAUTHORIZED
        );

        let authed = AuthOutcome::Authenticated(principal);
        assert!(require_permission(Some(&authed), "orders:read").is_ok());
        assert_eq!(
            require_permission(Some(&authed), "orders:manage")
                .unwrap_err()
                .status(),
            StatusCode::FORBIDDEN
        );

        assert_eq!(
            api_problem(AppError::single_validation("F", "bad")).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            api_problem(AppError::problem("P", "bad")).status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            api_problem(AppError::not_found("NF", "missing")).status(),
            StatusCode::NOT_FOUND
        );
        assert_eq!(
            api_problem(AppError::conflict("CF", "dup")).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            api_problem(AppError::failure("FL", "err")).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );

        let valid_id = Uuid::now_v7();
        assert_eq!(
            parse_uuid_param(&valid_id.to_string(), "id").unwrap(),
            valid_id
        );
        assert_eq!(
            parse_uuid_param("not-a-uuid", "id").unwrap_err().status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn api_json_and_optional_json_extractors_handle_valid_empty_null_and_invalid() {
        let req_ok = Request::builder()
            .body(Body::from(r#"{"name":"modular_monolith"}"#))
            .unwrap();
        let ApiJson(parsed) = ApiJson::<SampleBody>::from_request(req_ok, &())
            .await
            .expect("valid json");
        assert_eq!(parsed.name, "modular_monolith");

        let req_bad = Request::builder().body(Body::from("{bad")).unwrap();
        let err_resp = ApiJson::<SampleBody>::from_request(req_bad, &())
            .await
            .err()
            .expect("invalid json");
        assert_eq!(err_resp.status(), StatusCode::BAD_REQUEST);

        let opt_empty = Request::builder().body(Body::from("   ")).unwrap();
        let OptionalJson(none_empty) = OptionalJson::<SampleBody>::from_request(opt_empty, &())
            .await
            .expect("empty optional");
        assert!(none_empty.is_none());

        let opt_null = Request::builder().body(Body::from("null")).unwrap();
        let OptionalJson(none_null) = OptionalJson::<SampleBody>::from_request(opt_null, &())
            .await
            .expect("null optional");
        assert!(none_null.is_none());

        let opt_some = Request::builder()
            .body(Body::from(r#"{"name":"x"}"#))
            .unwrap();
        let OptionalJson(some_val) = OptionalJson::<SampleBody>::from_request(opt_some, &())
            .await
            .expect("some optional");
        assert_eq!(some_val, Some(SampleBody { name: "x".into() }));

        let opt_bad = Request::builder().body(Body::from("{invalid")).unwrap();
        let opt_err = OptionalJson::<SampleBody>::from_request(opt_bad, &())
            .await
            .err()
            .expect("bad optional");
        assert_eq!(opt_err.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn routing_problems_and_rate_limited_requests_are_problem_details() {
        for (status, title) in [
            (StatusCode::NOT_FOUND, "General.NotFound"),
            (StatusCode::METHOD_NOT_ALLOWED, "General.MethodNotAllowed"),
        ] {
            let response = routing_problem(status);
            assert_eq!(response.status(), status);
            assert_eq!(
                response.headers()[axum::http::header::CONTENT_TYPE],
                "application/problem+json"
            );
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(json["title"], title);
            assert_eq!(json["status"], status.as_u16());
        }

        let limiter = Arc::new(FixedWindowRateLimiter::new(1, Duration::from_secs(60)));
        let app = Router::new()
            .route("/login", axum::routing::post(|| async { StatusCode::OK }))
            .route_layer(axum::middleware::from_fn_with_state(limiter, rate_limit));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/login", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = reqwest::Client::new();
        assert_eq!(client.post(&url).send().await.unwrap().status(), 200);
        let limited = client.post(&url).send().await.unwrap();
        assert_eq!(limited.status(), 429);
        let retry_after: u64 = limited.headers()["retry-after"]
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((1..=60).contains(&retry_after));
        let json: serde_json::Value = limited.json().await.unwrap();
        assert_eq!(json["title"], "Too many requests");
    }
}
