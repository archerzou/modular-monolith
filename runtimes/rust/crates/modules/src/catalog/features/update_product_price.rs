use crate::catalog::contracts::ProductPriceUpdatedIntegrationEvent;
use crate::catalog::database::CatalogDb;
use crate::catalog::domain::ProductPriceUpdatedDomainEvent;
use crate::catalog::features::permissions::PERM_MODIFY_CATALOG;
use crate::catalog::CatalogModule;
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
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use modular_monolith_common::web::RawIdPath;
use rust_decimal::Decimal;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

pub struct UpdateProductPriceHandler;

impl UpdateProductPriceHandler {
    pub async fn handle(
        db: &CatalogDb,
        clock: &Clock,
        product_id: Uuid,
        unit_price: Decimal,
    ) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(product_id, "ProductId");
        v.check(
            unit_price > Decimal::ZERO,
            "UnitPrice.GreaterThan",
            "'UnitPrice' must be greater than zero.",
        );
        v.finish()?;

        db.change_product(product_id, |product| {
            product.update_price(unit_price, clock.utc_now())
        })
        .await
    }
}

pub struct ProductPriceUpdatedDomainEventHandler;

impl ProductPriceUpdatedDomainEventHandler {
    pub async fn handle(
        event_bus: &dyn EventBus,
        event_id: Uuid,
        occurred_on_utc: DateTime<Utc>,
        ev: ProductPriceUpdatedDomainEvent,
    ) -> AppResult<()> {
        publish_integration_event(
            event_bus,
            &ProductPriceUpdatedIntegrationEvent {
                id: event_id,
                occurred_on_utc,
                product_id: ev.product_id,
                sku: ev.sku,
                previous_unit_price: ev.previous_unit_price,
                new_unit_price: ev.new_unit_price,
                currency: ev.currency,
            },
        )
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateProductPriceRequest {
    #[serde(default, with = "rust_decimal::serde::float")]
    unit_price: Decimal,
}

pub(crate) async fn update_product_price(
    State(module): State<Arc<CatalogModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
    ApiJson(req): ApiJson<UpdateProductPriceRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MODIFY_CATALOG) {
        return resp;
    }
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match UpdateProductPriceHandler::handle(&module.db, &module.clock, id, req.unit_price).await {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
