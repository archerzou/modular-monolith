use crate::shipments::contracts::ShipmentDeliveredIntegrationEvent;
use crate::shipments::database::ShipmentsDb;
use crate::shipments::domain::ShipmentDeliveredDomainEvent;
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
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use std::sync::Arc;
use uuid::Uuid;

pub struct ConfirmShipmentDeliveryHandler;

impl ConfirmShipmentDeliveryHandler {
    pub async fn handle(db: &ShipmentsDb, clock: &Clock, shipment_id: Uuid) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(shipment_id, "ShipmentId");
        v.finish()?;

        db.change(shipment_id, |shipment| {
            shipment.confirm_delivery(clock.utc_now())
        })
        .await
    }
}

pub struct ShipmentDeliveredDomainEventHandler;

impl ShipmentDeliveredDomainEventHandler {
    pub async fn handle(
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: ShipmentDeliveredDomainEvent,
    ) -> AppResult<()> {
        publish_integration_event(
            event_bus,
            &ShipmentDeliveredIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                shipment_id: ev.shipment_id,
                shipment_number: ev.shipment_number,
                order_id: ev.order_id,
                delivered_at_utc: ev.delivered_at_utc,
            },
        )
        .await
    }
}

pub(crate) async fn confirm_delivery(
    State(module): State<Arc<ShipmentsModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MANAGE_SHIPMENTS) {
        return resp;
    }
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match ConfirmShipmentDeliveryHandler::handle(&module.db, &module.clock, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
