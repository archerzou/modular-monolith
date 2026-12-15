use std::sync::atomic::Ordering;

use crate::catalog::domain::{CatalogErrors, Category, Product, ProductStatus};
use modular_monolith_common::database::insert_outbox_events;
use modular_monolith_common::database::run_in_module_tx;
use modular_monolith_common::database::try_active_module_tx;
use modular_monolith_common::database::OutboxWakeupSignal;
use modular_monolith_common::domain::AppError;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::catalog::database::SCHEMA;

/// The catalog module database: aggregate persistence and outbox writes.
pub struct CatalogDb {
    pub(crate) pool: PgPool,
    pub(crate) wakeup: OutboxWakeupSignal,
}

impl CatalogDb {
    pub async fn get_category_by_id(&self, id: Uuid) -> AppResult<Option<Category>> {
        let row_opt = sqlx::query(
            "SELECT id, slug, name, description, created_at_utc FROM catalog.categories WHERE id = $1",
        )
        .bind(id)
        .fetch_optional(&self.pool)
        .await
        .map_err(|e| AppError::failure("Catalog.DbError", e.to_string()))?;

        Ok(row_opt.map(|r| Category {
            id: r.get("id"),
            slug: r.get("slug"),
            name: r.get("name"),
            description: r.get("description"),
            created_at_utc: r.get("created_at_utc"),
        }))
    }

    pub async fn exists_category_by_slug(&self, slug: &str) -> AppResult<bool> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM catalog.categories WHERE slug = $1)")
            .bind(slug)
            .fetch_one(&self.pool)
            .await
            .map_err(|e| AppError::failure("Catalog.DbError", e.to_string()))
    }

    pub async fn insert_category(&self, category: &Category) -> AppResult<()> {
        let res = sqlx::query(
            "INSERT INTO catalog.categories (id, slug, name, description, created_at_utc) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(category.id)
        .bind(&category.slug)
        .bind(&category.name)
        .bind(&category.description)
        .bind(category.created_at_utc)
        .execute(&self.pool)
        .await;

        if let Err(err) = res {
            if let Some(db_err) = err.as_database_error() {
                if db_err.code().as_deref() == Some("23505") {
                    return Err(CatalogErrors::category_slug_exists());
                }
            }
            return Err(AppError::failure(
                "Catalog.CategoryInsertFailed",
                err.to_string(),
            ));
        }
        Ok(())
    }

    /// The product under a row lock, so two changes of one product run one after the other and
    /// neither writes back a stale status or price. Only meaningful inside [`CatalogDb::in_tx`].
    pub async fn get_product_for_update(&self, id: Uuid) -> AppResult<Option<Product>> {
        let shared = try_active_module_tx("catalog")
            .ok_or_else(|| AppError::failure("Catalog.TxClosed", "Active tx missing"))?;
        let mut guard = shared.tx.lock().await;
        let tx = guard
            .as_mut()
            .ok_or_else(|| AppError::failure("Catalog.TxClosed", "Active tx missing"))?;
        let row_opt = sqlx::query(
            r#"SELECT id, category_id, sku, name, description, unit_price, currency, weight_grams,
                      status, created_at_utc, updated_at_utc
               FROM catalog.products
               WHERE id = $1
               FOR UPDATE"#,
        )
        .bind(id)
        .fetch_optional(&mut **tx)
        .await
        .map_err(|e| AppError::failure("Catalog.DbError", e.to_string()))?;

        Ok(row_opt.map(|r| {
            let status_raw: String = r.get("status");
            Product::rehydrate(
                r.get("id"),
                r.get("category_id"),
                r.get("sku"),
                r.get("name"),
                r.get("description"),
                r.get("unit_price"),
                r.get("currency"),
                r.get("weight_grams"),
                ProductStatus::parse(&status_raw),
                r.get("created_at_utc"),
                r.get("updated_at_utc"),
            )
        }))
    }

    /// Runs `fut` inside one catalog transaction, joining the ambient one when there is one.
    pub async fn in_tx<F, T>(&self, fut: F) -> AppResult<T>
    where
        F: std::future::Future<Output = AppResult<T>>,
    {
        run_in_module_tx(&self.pool, SCHEMA, &self.wakeup, fut).await
    }

    /// Loads the product under a row lock, applies `change` and writes it back with its events,
    /// all in one transaction. A change the domain refuses writes nothing.
    pub async fn change_product(
        &self,
        id: Uuid,
        change: impl FnOnce(&mut Product) -> AppResult<()>,
    ) -> AppResult<()> {
        self.in_tx(async {
            let Some(mut product) = self.get_product_for_update(id).await? else {
                return Err(CatalogErrors::product_not_found(id));
            };
            change(&mut product)?;
            let events = product.take_domain_events();
            self.update_product(&product, &events).await
        })
        .await
    }

    pub async fn exists_product_by_sku(&self, sku: &str) -> AppResult<bool> {
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM catalog.products WHERE sku = $1)")
            .bind(sku)
            .fetch_one(&self.pool)
            .await
            .map_err(|e| AppError::failure("Catalog.DbError", e.to_string()))
    }

    pub async fn insert_product(
        &self,
        product: &Product,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("catalog") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Catalog.TxClosed", "Active tx missing"))?;
            write_product_insert(tx, product).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Catalog.BeginTx", e.to_string()))?;
        write_product_insert(&mut tx, product).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Catalog.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }

    pub async fn update_product(
        &self,
        product: &Product,
        events: &[DomainEventEnvelope],
    ) -> AppResult<()> {
        if let Some(shared) = try_active_module_tx("catalog") {
            let mut guard = shared.tx.lock().await;
            let tx = guard
                .as_mut()
                .ok_or_else(|| AppError::failure("Catalog.TxClosed", "Active tx missing"))?;
            write_product_update(tx, product).await?;
            if insert_outbox_events(tx, SCHEMA, events).await? {
                shared.wrote_outbox.store(true, Ordering::SeqCst);
            }
            return Ok(());
        }

        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| AppError::failure("Catalog.BeginTx", e.to_string()))?;
        write_product_update(&mut tx, product).await?;
        let wrote = insert_outbox_events(&mut tx, SCHEMA, events).await?;
        tx.commit()
            .await
            .map_err(|e| AppError::failure("Catalog.CommitTx", e.to_string()))?;
        if wrote {
            self.wakeup.pulse();
        }
        Ok(())
    }
}

async fn write_product_insert(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    product: &Product,
) -> AppResult<()> {
    let res = sqlx::query(
        r#"INSERT INTO catalog.products (
            id, category_id, sku, name, description, unit_price, currency,
            weight_grams, status, created_at_utc, updated_at_utc
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)"#,
    )
    .bind(product.id)
    .bind(product.category_id)
    .bind(&product.sku)
    .bind(&product.name)
    .bind(&product.description)
    .bind(product.unit_price)
    .bind(&product.currency)
    .bind(product.weight_grams)
    .bind(product.status.as_str())
    .bind(product.created_at_utc)
    .bind(product.updated_at_utc)
    .execute(&mut **tx)
    .await;

    if let Err(err) = res {
        if let Some(db_err) = err.as_database_error() {
            if db_err.code().as_deref() == Some("23505") {
                return Err(CatalogErrors::duplicate_sku(&product.sku));
            }
        }
        return Err(AppError::failure(
            "Catalog.ProductInsertFailed",
            err.to_string(),
        ));
    }
    Ok(())
}

async fn write_product_update(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    product: &Product,
) -> AppResult<()> {
    sqlx::query(
        r#"UPDATE catalog.products
           SET name = $2, description = $3, unit_price = $4, weight_grams = $5,
               status = $6, updated_at_utc = $7
           WHERE id = $1"#,
    )
    .bind(product.id)
    .bind(&product.name)
    .bind(&product.description)
    .bind(product.unit_price)
    .bind(product.weight_grams)
    .bind(product.status.as_str())
    .bind(product.updated_at_utc)
    .execute(&mut **tx)
    .await
    .map_err(|e| AppError::failure("Catalog.ProductUpdateFailed", e.to_string()))?;
    Ok(())
}
