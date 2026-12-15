use std::collections::HashMap;

use async_trait::async_trait;
use modular_monolith_common::domain::AppResult;
use uuid::Uuid;

use crate::catalog::contracts::public_api::ProductSnapshot;

#[async_trait]
pub trait CatalogPublicApi: Send + Sync {
    async fn get_active_products_by_ids(
        &self,
        product_ids: &[Uuid],
    ) -> AppResult<HashMap<Uuid, ProductSnapshot>>;
}
