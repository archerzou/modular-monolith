use crate::inventory::database::InventoryDb;
use crate::inventory::features::permissions::PERM_MODIFY_INVENTORY;
use crate::inventory::InventoryModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use std::sync::Arc;
use uuid::Uuid;

pub struct CancelPurchaseOrderHandler;

impl CancelPurchaseOrderHandler {
    pub async fn handle(db: &InventoryDb, clock: &Clock, id: Uuid) -> AppResult<()> {
        db.cancel_order(id, clock.utc_now()).await
    }
}

pub(crate) async fn cancel_purchase_order(
    State(module): State<Arc<InventoryModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|ext| &ext.0), PERM_MODIFY_INVENTORY) {
        return resp;
    }
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match CancelPurchaseOrderHandler::handle(&module.db, &module.clock, id).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
