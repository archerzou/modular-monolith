use crate::catalog::database::CatalogDb;
use crate::catalog::domain::CatalogErrors;
use crate::catalog::domain::Product;
use crate::catalog::features::permissions::PERM_MODIFY_CATALOG;
use crate::catalog::features::validation::is_slug_or_sku_chars;
use crate::catalog::CatalogModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::header;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use axum::Json;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use modular_monolith_common::kernel::Validator;
use modular_monolith_common::web::api_problem;
use modular_monolith_common::web::null_as_empty;
use modular_monolith_common::web::require_permission;
use modular_monolith_common::web::ApiJson;
use modular_monolith_common::web::AuthOutcome;
use rust_decimal::Decimal;
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct CreateProductCommand {
    pub category_id: Uuid,
    pub sku: String,
    pub name: String,
    pub description: String,
    pub unit_price: Decimal,
    pub currency: String,
    pub weight_grams: i32,
    pub publish_immediately: bool,
}

pub struct CreateProductHandler;

impl CreateProductHandler {
    pub async fn handle(
        db: &CatalogDb,
        clock: &Clock,
        cmd: CreateProductCommand,
    ) -> AppResult<Uuid> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.category_id, "CategoryId");
        v.not_empty(&cmd.sku, "Sku");
        v.max_len(&cmd.sku, 40, "Sku");
        v.check(
            is_slug_or_sku_chars(&cmd.sku),
            "Sku.InvalidFormat",
            "'Sku' must match ^[a-zA-Z0-9-]+$.",
        );
        v.not_empty(&cmd.name, "Name");
        v.max_len(&cmd.name, 200, "Name");
        v.max_len(&cmd.description, 2000, "Description");
        v.check(
            cmd.unit_price > Decimal::ZERO,
            "UnitPrice.GreaterThan",
            "'UnitPrice' must be greater than zero.",
        );
        v.not_empty(&cmd.currency, "Currency");
        v.check(
            cmd.currency.chars().count() == 3,
            "Currency.Length",
            "'Currency' must be a 3-letter ISO currency code.",
        );
        v.check(
            cmd.weight_grams > 0,
            "WeightGrams.GreaterThan",
            "'WeightGrams' must be greater than zero.",
        );
        v.finish()?;

        if db.get_category_by_id(cmd.category_id).await?.is_none() {
            return Err(CatalogErrors::category_not_found(cmd.category_id));
        }

        let normalized_sku = cmd.sku.trim().to_ascii_uppercase();
        if db.exists_product_by_sku(&normalized_sku).await? {
            return Err(CatalogErrors::duplicate_sku(&normalized_sku));
        }

        let now = clock.utc_now();
        let mut product = Product::create_draft(
            cmd.category_id,
            &normalized_sku,
            &cmd.name,
            &cmd.description,
            cmd.unit_price,
            &cmd.currency,
            cmd.weight_grams,
            now,
        )?;

        if cmd.publish_immediately {
            product.publish(now)?;
        }

        let events = product.take_domain_events();
        db.insert_product(&product, &events).await?;
        Ok(product.id)
    }
}

fn default_publish_immediately() -> bool {
    true
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateProductRequest {
    #[serde(default)]
    category_id: Uuid,
    #[serde(default, deserialize_with = "null_as_empty")]
    sku: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    name: String,
    description: Option<String>,
    #[serde(default, with = "rust_decimal::serde::float")]
    unit_price: Decimal,
    currency: Option<String>,
    #[serde(default)]
    weight_grams: i32,
    #[serde(default = "default_publish_immediately")]
    publish_immediately: bool,
}

pub(crate) async fn create_product(
    State(module): State<Arc<CatalogModule>>,
    auth: Option<Extension<AuthOutcome>>,
    ApiJson(req): ApiJson<CreateProductRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MODIFY_CATALOG) {
        return resp;
    }
    match CreateProductHandler::handle(
        &module.db,
        &module.clock,
        CreateProductCommand {
            category_id: req.category_id,
            sku: req.sku,
            name: req.name,
            description: req.description.unwrap_or_default(),
            unit_price: req.unit_price,
            currency: req.currency.unwrap_or_else(|| "USD".to_string()),
            weight_grams: req.weight_grams,
            publish_immediately: req.publish_immediately,
        },
    )
    .await
    {
        Ok(id) => (
            StatusCode::CREATED,
            [(header::LOCATION, format!("/api/catalog/products/{id}"))],
            Json(serde_json::json!({ "productId": id })),
        )
            .into_response(),
        Err(err) => api_problem(err),
    }
}
