use std::collections::HashMap;

use crate::catalog::contracts::{CatalogPublicApi, ProductSnapshot};
use async_trait::async_trait;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use sqlx::{PgPool, Row};
use uuid::Uuid;

/// Read-only snapshot API other modules use through `contracts::CatalogPublicApi`.
pub(crate) struct CatalogPublicApiImpl {
    pub(crate) pool: PgPool,
}

#[async_trait]
impl CatalogPublicApi for CatalogPublicApiImpl {
    async fn get_active_products_by_ids(
        &self,
        product_ids: &[Uuid],
    ) -> AppResult<HashMap<Uuid, ProductSnapshot>> {
        if product_ids.is_empty() {
            return Ok(HashMap::new());
        }

        let rows = sqlx::query(
            r#"SELECT id, sku, name, unit_price, currency, weight_grams
               FROM catalog.products
               WHERE id = ANY($1) AND status = 'Active'"#,
        )
        .bind(product_ids)
        .fetch_all(&self.pool)
        .await
        .map_err(|e| AppError::failure("Catalog.PublicApiError", e.to_string()))?;

        let mut map = HashMap::with_capacity(rows.len());
        for r in rows {
            let id: Uuid = r.get("id");
            map.insert(
                id,
                ProductSnapshot {
                    product_id: id,
                    sku: r.get("sku"),
                    name: r.get("name"),
                    unit_price: r.get("unit_price"),
                    currency: r.get("currency"),
                    weight_grams: r.get("weight_grams"),
                },
            );
        }
        Ok(map)
    }
}
