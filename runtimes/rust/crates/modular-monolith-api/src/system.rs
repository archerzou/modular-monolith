//! System endpoints: health, readiness, architecture, event-bus dead letters, demo personas, OpenAPI.

use std::sync::Arc;
use std::time::Instant;

use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use modular_monolith_common::auth::AuthConfig;
use modular_monolith_common::database::check_schema_health;
use modular_monolith_common::database::RegisteredModuleSchema;
use modular_monolith_common::event_bus::EventBusDiagnostics;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiRouter;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use sqlx::PgPool;
use uuid::Uuid;

use crate::seed::DEMO_PERSONAS;

const PERM_SYSTEM_READ: &str = "system:read";
const PERM_SYSTEM_MANAGE: &str = "system:manage";

#[derive(Clone)]
pub(crate) struct SystemState {
    pub pool: PgPool,
    pub auth_config: AuthConfig,
    pub otlp_enabled: bool,
    pub modules: Vec<RegisteredModuleSchema>,
    pub diagnostics: Arc<EventBusDiagnostics>,
    pub expose_demo_personas: bool,
}

/// Routes that appear in the OpenAPI document. `/openapi/v1.json` itself is added by the host.
pub(crate) fn system_router(state: SystemState) -> ApiRouter {
    ApiRouter::new()
        .get("/health", health_endpoint)
        .get("/ready", ready_endpoint)
        .get("/api/system/architecture", architecture_endpoint)
        .get("/api/system/event-bus/dead-letters", dead_letters_endpoint)
        .post(
            "/api/system/event-bus/dead-letters/{id}/replay",
            replay_dead_letter_endpoint,
        )
        .get("/api/system/demo-personas", demo_personas_endpoint)
        .with_state(state)
}

async fn health_endpoint() -> Response {
    (
        StatusCode::OK,
        Json(serde_json::json!({
            "status": "Healthy",
            "totalDurationMs": 0.05,
            "checks": []
        })),
    )
        .into_response()
}

async fn ready_endpoint(State(state): State<SystemState>) -> Response {
    let start = Instant::now();
    let schemas = ["users", "catalog", "inventory", "orders", "shipments"];
    let mut checks = Vec::with_capacity(schemas.len());
    let mut all_healthy = true;

    for schema in schemas {
        match check_schema_health(&state.pool, schema).await {
            Ok(duration_ms) => {
                checks.push(serde_json::json!({
                    "name": format!("schema:{schema}"),
                    "status": "Healthy",
                    "durationMs": duration_ms,
                    "error": null
                }));
            }
            Err(err) => {
                all_healthy = false;
                checks.push(serde_json::json!({
                    "name": format!("schema:{schema}"),
                    "status": "Unhealthy",
                    "durationMs": 0.0,
                    "error": err
                }));
            }
        }
    }

    let total_ms = (start.elapsed().as_secs_f64() * 1000.0 * 100.0).round() / 100.0;
    let status_code = if all_healthy {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let status_str = if all_healthy { "Healthy" } else { "Unhealthy" };

    (
        status_code,
        Json(serde_json::json!({
            "status": status_str,
            "totalDurationMs": total_ms,
            "checks": checks
        })),
    )
        .into_response()
}

/// Anonymous: the web console reads the auth mode from here before sign-in, so it carries no
/// endpoints, error text or dead letters.
async fn architecture_endpoint(State(state): State<SystemState>) -> Response {
    let oidc_authority = if state.auth_config.is_oidc_mode() {
        state.auth_config.oidc_authority.clone()
    } else {
        None
    };
    let payload = serde_json::json!({
        "service": "Modular Monolith",
        "runtime": "Rust (Axum + SQLx)",
        "databaseEngine": "PostgreSQL 18 (Schema-per-Module)",
        "messagingTransport": state.diagnostics.transport_name(),
        "authentication": {
            "mode": state.auth_config.mode,
            "authorizationModel": "In-App RBAC (permissions resolved by the Users module)",
            "oidcAuthority": oidc_authority
        },
        "openTelemetry": {
            "otlpExporterEnabled": state.otlp_enabled,
            "signals": ["Traces", "Metrics", "Logs"]
        },
        "modules": state.modules,
        "eventBus": state.diagnostics.snapshot().await
    });
    (StatusCode::OK, Json(payload)).into_response()
}

async fn dead_letters_endpoint(
    State(state): State<SystemState>,
    auth: Option<Extension<AuthOutcome>>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_SYSTEM_READ) {
        return resp;
    }
    (StatusCode::OK, Json(state.diagnostics.dead_letters())).into_response()
}

async fn replay_dead_letter_endpoint(
    State(state): State<SystemState>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_SYSTEM_MANAGE) {
        return resp;
    }
    // An id that is not a GUID cannot name a dead letter, so it is simply not found.
    let Ok(id) = Uuid::parse_str(raw_id.trim()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if state.diagnostics.replay_dead_letter(id).await {
        StatusCode::NO_CONTENT.into_response()
    } else {
        StatusCode::NOT_FOUND.into_response()
    }
}

/// Always mapped: an empty list tells the console there is nothing to offer.
async fn demo_personas_endpoint(State(state): State<SystemState>) -> Response {
    if state.expose_demo_personas {
        (StatusCode::OK, Json(DEMO_PERSONAS)).into_response()
    } else {
        (StatusCode::OK, Json(serde_json::json!([]))).into_response()
    }
}
