use crate::catalog::database::CatalogDb;
use crate::catalog::features::permissions::PERM_MODIFY_CATALOG;
use crate::catalog::CatalogModule;
use axum::extract::Extension;
use axum::extract::State;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::response::Response;
use modular_monolith_common::domain::AppResult;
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
pub struct UpdateProductDetailsCommand {
    pub product_id: Uuid,
    pub name: String,
    pub description: String,
    pub weight_grams: i32,
}

pub struct UpdateProductDetailsHandler;

impl UpdateProductDetailsHandler {
    pub async fn handle(
        db: &CatalogDb,
        clock: &Clock,
        cmd: UpdateProductDetailsCommand,
    ) -> AppResult<()> {
        let mut v = Validator::new();
        v.not_nil_uuid(cmd.product_id, "ProductId");
        v.not_empty(&cmd.name, "Name");
        v.max_len(&cmd.name, 200, "Name");
        v.max_len(&cmd.description, 2000, "Description");
        v.check(
            cmd.weight_grams > 0,
            "WeightGrams.GreaterThan",
            "'WeightGrams' must be greater than zero.",
        );
        v.finish()?;

        db.change_product(cmd.product_id, |product| {
            product.update_details(
                &cmd.name,
                &cmd.description,
                cmd.weight_grams,
                clock.utc_now(),
            )
        })
        .await
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateProductDetailsRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    name: String,
    description: Option<String>,
    #[serde(default)]
    weight_grams: i32,
}

pub(crate) async fn update_product_details(
    State(module): State<Arc<CatalogModule>>,
    auth: Option<Extension<AuthOutcome>>,
    axum::extract::Path(raw_id): RawIdPath,
    ApiJson(req): ApiJson<UpdateProductDetailsRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MODIFY_CATALOG) {
        return resp;
    }
    let id = match parse_uuid_param(&raw_id, "id") {
        Ok(id) => id,
        Err(resp) => return resp,
    };
    match UpdateProductDetailsHandler::handle(
        &module.db,
        &module.clock,
        UpdateProductDetailsCommand {
            product_id: id,
            name: req.name,
            description: req.description.unwrap_or_default(),
            weight_grams: req.weight_grams,
        },
    )
    .await
    {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => api_problem(err),
    }
}
