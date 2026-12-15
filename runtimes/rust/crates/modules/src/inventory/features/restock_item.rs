use crate::inventory::database::InventoryDb;
use crate::inventory::domain::InventoryErrors;
use crate::inventory::features::permissions::PERM_MODIFY_INVENTORY;
use crate::inventory::InventoryModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::parse_uuid_param;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct RestockItemCommand {
    pub product_id: Uuid,
    pub quantity: i32,
    pub reference: String,
}

pub struct RestockItemHandler;

impl RestockItemHandler {
    pub async fn handle(db: &InventoryDb, clock: &Clock, cmd: RestockItemCommand) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.product_id, "ProductId");
        v.check(
            cmd.quantity > 0,
            "Quantity.GreaterThan",
            "'Quantity' must be greater than zero.",
        );
        v.max_len(&cmd.reference, 250, "Reference");
        v.finish()?;

        db.in_tx(async {
            let Some(mut item) = db.get_by_product_id_for_update(cmd.product_id).await? else {
                return Err(InventoryErrors::stock_item_not_found(cmd.product_id));
            };
            let movement = item.restock(cmd.quantity, &cmd.reference, clock.utc_now())?;
            let events = item.take_domain_events();
            db.update_stock_with_movement(&item, Some(&movement), &events)
                .await
        })
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RestockRequest {
    #[serde(default)]
    quantity: i32,
    reference: Option<String>,
}

pub(crate) async fn restock_item(
    State(module): State<Arc<InventoryModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_product_id): RawIdPath,
    ApiJson(req): ApiJson<RestockRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MODIFY_INVENTORY) {
        return resp;
    }
    let product_id = match parse_uuid_param(&raw_product_id, "productId") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match RestockItemHandler::handle(
        &module.db,
        &module.clock,
        RestockItemCommand {
            product_id,
            quantity: req.quantity,
            reference: req.reference.unwrap_or_default(),
        },
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
