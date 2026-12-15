use crate::shipments::contracts::ShipmentDispatchedIntegrationEvent;
use crate::shipments::database::ShipmentsDb;
use crate::shipments::domain::ShipmentDispatchedDomainEvent;
use crate::shipments::features::permissions::PERM_MANAGE_SHIPMENTS;
use crate::shipments::ShipmentsModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use chrono::DateTime;
use chrono::Utc;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::event_bus::publish_integration_event;
use modular_monolith_common::event_bus::EventBus;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct DispatchShipmentCommand {
    pub shipment_id: Uuid,
    pub carrier: String,
    pub tracking_code: Option<String>,
}

pub struct DispatchShipmentHandler;

impl DispatchShipmentHandler {
    pub async fn handle(
        db: &ShipmentsDb,
        clock: &Clock,
        cmd: DispatchShipmentCommand,
    ) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.shipment_id, "ShipmentId");
        v.not_empty(&cmd.carrier, "Carrier");
        v.max_len(&cmd.carrier, 80, "Carrier");
        if let Some(ref tc) = cmd.tracking_code {
            v.max_len(tc, 80, "TrackingCode");
        }
        v.finish()?;

        db.change(cmd.shipment_id, |shipment| {
            shipment.dispatch(&cmd.carrier, cmd.tracking_code.as_deref(), clock.utc_now())
        })
        .await
    }
}

pub struct ShipmentDispatchedDomainEventHandler;

impl ShipmentDispatchedDomainEventHandler {
    pub async fn handle(
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: ShipmentDispatchedDomainEvent,
    ) -> AppResult<()> {
        publish_integration_event(
            event_bus,
            &ShipmentDispatchedIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                shipment_id: ev.shipment_id,
                shipment_number: ev.shipment_number,
                order_id: ev.order_id,
                carrier: ev.carrier,
                tracking_code: ev.tracking_code,
            },
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DispatchShipmentRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    carrier: String,
    tracking_code: Option<String>,
}

pub(crate) async fn dispatch_shipment(
    State(module): State<Arc<ShipmentsModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
    ApiJson(req): ApiJson<DispatchShipmentRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MANAGE_SHIPMENTS) {
        return resp;
    }
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match DispatchShipmentHandler::handle(
        &module.db,
        &module.clock,
        DispatchShipmentCommand {
            shipment_id: id,
            carrier: req.carrier,
            tracking_code: req.tracking_code,
        },
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
