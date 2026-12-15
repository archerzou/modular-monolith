use crate::catalog::database::CatalogDb;
use crate::catalog::domain::CatalogErrors;
use crate::catalog::domain::Category;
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
use serde::Deserialize;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct CreateCategoryCommand {
    pub slug: String,
    pub name: String,
    pub description: String,
}

pub struct CreateCategoryHandler;

impl CreateCategoryHandler {
    pub async fn handle(
        db: &CatalogDb,
        clock: &Clock,
        cmd: CreateCategoryCommand,
    ) -> AppResult<Uuid> {
        let mut v = Validator::new();
        v.not_empty(&cmd.slug, "Slug");
        v.max_len(&cmd.slug, 80, "Slug");
        v.check(
            is_slug_or_sku_chars(&cmd.slug),
            "Slug.InvalidFormat",
            "'Slug' must match ^[a-zA-Z0-9-]+$.",
        );
        v.not_empty(&cmd.name, "Name");
        v.max_len(&cmd.name, 120, "Name");
        v.max_len(&cmd.description, 500, "Description");
        v.finish()?;

        let slug = cmd.slug.trim().to_ascii_lowercase();
        if db.exists_category_by_slug(&slug).await? {
            return Err(CatalogErrors::category_slug_exists());
        }

        let category = Category::create(&slug, &cmd.name, &cmd.description, clock.utc_now())?;
        db.insert_category(&category).await?;
        Ok(category.id)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateCategoryRequest {
    #[serde(default, deserialize_with = "null_as_empty")]
    slug: String,
    #[serde(default, deserialize_with = "null_as_empty")]
    name: String,
    description: Option<String>,
}

pub(crate) async fn create_category(
    State(module): State<Arc<CatalogModule>>,
    auth: Option<Extension<AuthOutcome>>,
    ApiJson(req): ApiJson<CreateCategoryRequest>,
) -> Response {
    if let Err(resp) = require_permission(auth.as_ref().map(|e| &e.0), PERM_MODIFY_CATALOG) {
        return resp;
    }
    match CreateCategoryHandler::handle(
        &module.db,
        &module.clock,
        CreateCategoryCommand {
            slug: req.slug,
            name: req.name,
            description: req.description.unwrap_or_default(),
        },
    )
    .await
    {
        Ok(id) => (
            StatusCode::CREATED,
            [(header::LOCATION, format!("/api/catalog/categories/{id}"))],
            Json(serde_json::json!({ "categoryId": id })),
        )
            .into_response(),
        Err(err) => api_problem(err),
    }
}
