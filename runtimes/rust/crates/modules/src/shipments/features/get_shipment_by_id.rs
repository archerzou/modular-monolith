use crate::shipments::domain::ShipmentErrors;
use crate::shipments::features::get_shipments::{
    map_shipment_response, shipment_items_from_row, shipment_items_lateral, ShipmentResponse,
};
use crate::shipments::features::permissions::PERM_MANAGE_SHIPMENTS;
use crate::shipments::features::permissions::PERM_READ_SHIPMENTS;
use crate::shipments::ShipmentsModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use sqlx::PgPool;
use std::sync::Arc;
use uuid::Uuid;

pub struct GetShipmentByIdHandler;

impl GetShipmentByIdHandler {
    pub async fn handle(
        pool: &PgPool,
        shipment_id: Uuid,
        owner: Option<uuid::Uuid>,
    ) -> AppResult<ShipmentResponse> {
        let Some(row) = sqlx::query(concat!(
            r#"SELECT
                s.id,
                s.shipment_number,
                s.order_id,
                s.order_number,
                s.recipient_name,
                s.shipping_street,
                s.shipping_city,
                s.shipping_country,
                s.shipping_postal_code,
                s.status,
                s.carrier,
                s.tracking_code,
                s.created_at_utc,
                s.dispatched_at_utc,
                s.delivered_at_utc,
                i.*
            FROM shipments.shipments s
            "#,
            shipment_items_lateral!("s.id"),
            r#"
            WHERE s.id = $1 AND ($2::uuid IS NULL OR s.customer_id = $2)"#
        ))
        .bind(shipment_id)
        .bind(owner)
        .fetch_optional(pool)
        .await
        .map_err(|e| AppError::failure("Shipments.QueryError", e.to_string()))?
        else {
            return Err(ShipmentErrors::not_found(shipment_id));
        };

        Ok(map_shipment_response(&row, shipment_items_from_row(&row)))
    }
}

pub(crate) async fn get_shipment_by_id(
    State(module): State<Arc<ShipmentsModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
) -> Response {
    let principal = match require_permission(auth.as_ref().map(|e| &e.0), PERM_READ_SHIPMENTS) {
        Ok(p) => p,
        Err(resp) => return resp,
    };
    let owner = (!principal.has_permission(PERM_MANAGE_SHIPMENTS)).then_some(principal.user_id);
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match GetShipmentByIdHandler::handle(&module.pool, id, owner).await {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => api_problem(err),
    }
}
