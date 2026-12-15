use crate::inventory::database::InventoryDb;
use crate::inventory::domain::PurchaseOrder;
use crate::inventory::features::permissions::PERM_MODIFY_INVENTORY;
use crate::inventory::InventoryModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use serde::Deserialize;
use serde::Serialize;
use std::sync::Arc;
use uuid::Uuid;

pub struct OpenPurchaseOrderHandler;

impl OpenPurchaseOrderHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        product_id: Uuid,
        supplier: &str,
        quantity: i32,
    ) -> AppResult<Uuid> {
        let order = PurchaseOrder::open(product_id, supplier, quantity, clock.utc_now())?;
        db.insert_order(&order).await?;
        Ok(order.id)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OpenedOrder {
    purchase_order_id: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenRequest {
    #[serde(default)]
    product_id: Uuid,
    #[serde(default, deserialize_with = "null_as_empty")]
    supplier: String,
    #[serde(default)]
    quantity: i32,
}

pub(crate) async fn open_purchase_order(
    State(module): State<Arc<InventoryModule>>,
    auth: Option<Extension<AuthOutcome>>,

    ApiJson(req): ApiJson<OpenRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|ext| &ext.0), PERM_MODIFY_INVENTORY) {
        return resp;
    }

    match OpenPurchaseOrderHandler::handle(
        &module.db,
        &module.clock,
        req.product_id,
        &req.supplier,
        req.quantity,
    )
    .await
    {
        Ok(id) => (
            StatusCode::CREATED,
            Json(OpenedOrder {
                purchase_order_id: id,
            }),
        )
            .into_response(),
        Err(err) => api_problem(err),
    }
}
