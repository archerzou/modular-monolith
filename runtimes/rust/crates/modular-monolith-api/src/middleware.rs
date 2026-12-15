//! Per-request W3C trace context, server span and bearer-token authentication.

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{MatchedPath, Request, State};
use axum::http::{header, HeaderName, HeaderValue};
use axum::middleware::Next;
use axum::response::Response;
use modular_monolith_common::auth::external_identity_key;
use modular_monolith_common::auth::permissions_cache_key;
use modular_monolith_common::auth::verify_hs512_jwt;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::auth::ExternalIdentityInfo;
use modular_monolith_common::auth::InMemoryCache;
use modular_monolith_common::auth::OidcJwtVerifier;
use modular_monolith_common::auth::PermissionsResponse;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::ErrorType;
use modular_monolith_common::metrics::metrics;
use modular_monolith_common::metrics::HTTP_SERVER_REQUEST_DURATION;
use modular_monolith_common::telemetry::unix_time_nanos;
use modular_monolith_common::telemetry::with_trace_parent;
use modular_monolith_common::telemetry::RecordedSpan;
use modular_monolith_common::telemetry::SpanKind;
use modular_monolith_common::telemetry::SpanSink;
use modular_monolith_common::telemetry::W3cTraceContext;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::AuthenticatedPrincipal;
use modular_monolith_modules::users::UsersPermissionService;

#[derive(Clone)]
pub(crate) struct MiddlewareState {
    pub auth_config: AuthConfig,
    pub oidc_verifier: Option<Arc<OidcJwtVerifier>>,
    pub cache: Arc<InMemoryCache>,
    pub permission_service: Arc<UsersPermissionService>,
    pub span_sink: Option<SpanSink>,
}

pub(crate) async fn trace_and_auth_middleware(
    State(state): State<MiddlewareState>,
    mut req: Request,
    next: Next,
) -> Response {
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let route = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| m.as_str().to_string());

    let incoming_tp = req
        .headers()
        .get("traceparent")
        .and_then(|v| v.to_str().ok())
        .and_then(W3cTraceContext::parse_traceparent);

    let (span_ctx, parent_span_id) = match incoming_tp {
        Some(parent) => {
            let (child, p_id) = parent.child_span();
            (child, Some(p_id))
        }
        None => (W3cTraceContext::generate_root(), None),
    };
    let active_tp = span_ctx.to_traceparent();

    let auth_outcome = resolve_auth_outcome(&state, req.headers()).await;

    let start_ns = unix_time_nanos();
    let mut response = match auth_outcome {
        Ok(auth_outcome) => {
            req.extensions_mut().insert(auth_outcome);
            with_trace_parent(Some(active_tp.clone()), next.run(req)).await
        }
        Err(error) => {
            tracing::error!(code = %error.code, error = %error.description, "Permission resolution failed");
            api_problem(error)
        }
    };
    let end_ns = unix_time_nanos();

    if let Ok(hv) = HeaderValue::from_str(&active_tp) {
        response
            .headers_mut()
            .insert(HeaderName::from_static("traceparent"), hv);
    }

    record_request_duration(
        &method,
        route.as_deref(),
        response.status().as_u16(),
        start_ns,
        end_ns,
    );

    if let Some(sink) = &state.span_sink {
        let status = response.status().as_u16();
        let status_error = if status >= 500 {
            Some(format!("HTTP {status}"))
        } else {
            None
        };
        sink.record_span(RecordedSpan {
            trace_id: span_ctx.trace_id,
            span_id: span_ctx.span_id,
            parent_span_id,
            name: format!("{method} {path}"),
            kind: SpanKind::Server,
            start_time_unix_nano: start_ns,
            end_time_unix_nano: end_ns,
            status_error,
            attributes: vec![
                ("http.request.method".into(), method),
                ("url.path".into(), path),
                ("http.response.status_code".into(), status.to_string()),
            ],
        });
    }

    response
}

/// `http.server.request.duration`, labelled by route template (`/api/users/{id}`), never by raw path.
fn record_request_duration(
    method: &str,
    route: Option<&str>,
    status: u16,
    start_ns: u64,
    end_ns: u64,
) {
    if !metrics().is_recording() {
        return;
    }
    let status = status.to_string();
    let mut attributes = vec![
        ("http.request.method", method),
        ("http.response.status_code", status.as_str()),
    ];
    if let Some(route) = route {
        attributes.push(("http.route", route));
    }
    metrics().record(
        HTTP_SERVER_REQUEST_DURATION,
        end_ns.saturating_sub(start_ns) as f64 / 1e9,
        &attributes,
    );
}

/// The caller's identity. An infrastructure fault while resolving permissions (the database is
/// down) is an `Err`, answered with 500 rather than 401, so a client does not drop a valid token.
async fn resolve_auth_outcome(
    state: &MiddlewareState,
    headers: &axum::http::HeaderMap,
) -> Result<AuthOutcome, AppError> {
    let Some(raw_auth) = headers
        .get(header::AUTHORIZATION)
        .and_then(|h| h.to_str().ok())
    else {
        return Ok(AuthOutcome::Anonymous);
    };

    let trimmed = raw_auth.trim();
    let Some(token) = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
        .map(str::trim)
        .filter(|t| !t.is_empty())
    else {
        return Ok(AuthOutcome::InvalidToken);
    };

    if !state.auth_config.is_oidc_mode() {
        let Ok(claims) = verify_hs512_jwt(&state.auth_config, token) else {
            return Ok(AuthOutcome::InvalidToken);
        };

        let identity_id = claims.nameid.clone().unwrap_or_else(|| claims.sub.clone());

        let Some(perms_resp) = get_cached_or_load_permissions(state, &identity_id, None).await?
        else {
            return Ok(AuthOutcome::InvalidToken);
        };

        let permissions: HashSet<String> = perms_resp.permissions.into_iter().collect();
        return Ok(AuthOutcome::Authenticated(AuthenticatedPrincipal {
            user_id: perms_resp.user_id,
            identity_id,
            email: claims.email,
            permissions,
        }));
    }

    let Some(verifier) = &state.oidc_verifier else {
        return Ok(AuthOutcome::InvalidToken);
    };
    let Ok(claims) = verifier.verify_token(token).await else {
        return Ok(AuthOutcome::InvalidToken);
    };
    let identity_id = external_identity_key(&claims.iss, &claims.sub);
    let email = claims.email.clone().unwrap_or_else(|| {
        format!(
            "{}@external.idp.local",
            identity_id.trim_start_matches("oidc:")
        )
    });
    let first_name = claims
        .given_name
        .clone()
        .unwrap_or_else(|| email.split('@').next().unwrap_or("External").to_string());
    let last_name = claims
        .family_name
        .clone()
        .unwrap_or_else(|| "User".to_string());

    let ext = if state.auth_config.oidc_auto_provision_users {
        Some(ExternalIdentityInfo {
            identity_id: identity_id.clone(),
            email: email.clone(),
            first_name,
            last_name,
        })
    } else {
        None
    };

    let Some(perms_resp) = get_cached_or_load_permissions(state, &identity_id, ext).await? else {
        return Ok(AuthOutcome::InvalidToken);
    };
    let permissions: HashSet<String> = perms_resp.permissions.into_iter().collect();
    Ok(AuthOutcome::Authenticated(AuthenticatedPrincipal {
        user_id: perms_resp.user_id,
        identity_id,
        email: Some(email),
        permissions,
    }))
}

async fn get_cached_or_load_permissions(
    state: &MiddlewareState,
    identity_id: &str,
    external_info: Option<ExternalIdentityInfo>,
) -> Result<Option<PermissionsResponse>, AppError> {
    let cache_key = permissions_cache_key(identity_id);
    if let Some(cached_val) = state.cache.get_json(&cache_key) {
        if let Ok(parsed) = serde_json::from_value::<PermissionsResponse>(cached_val) {
            return Ok(Some(parsed));
        }
    }

    let loaded = match external_info {
        Some(ext) => {
            state
                .permission_service
                .get_or_provision_external_user(ext)
                .await
        }
        None => {
            state
                .permission_service
                .get_user_permissions(identity_id)
                .await
        }
    };
    let loaded = match loaded {
        Ok(loaded) => loaded,
        // An unknown, inactive or refused identity is an invalid token; a fault is not.
        Err(error) if error.error_type == ErrorType::Failure => return Err(error),
        Err(_) => return Ok(None),
    };

    if let Ok(json_val) = serde_json::to_value(&loaded) {
        state
            .cache
            .set_json(&cache_key, json_val, Duration::from_secs(60));
    }
    Ok(Some(loaded))
}
