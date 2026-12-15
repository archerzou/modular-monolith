use crate::catalog::contracts::ProductPublishedIntegrationEvent;
use crate::inventory::database::lock_product_and_track_discontinuation;
use crate::inventory::database::InventoryDb;
use crate::inventory::domain::StockItem;
use crate::inventory::features::demo_opening_stock::DemoOpeningStock;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct ProvisionStockItemHandler;

impl ProvisionStockItemHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        product_id: Uuid,
        sku: &str,
        product_name: &str,
        initial_quantity: i32,
        reorder_threshold: i32,
    ) -> AppResult<()> {
        db.in_tx(async {
            let discontinued = lock_product_and_track_discontinuation(product_id, false).await?;
            if db.get_by_product_id(product_id).await?.is_some() {
                return Ok(());
            }
            let utc_now = clock.utc_now();
            let (mut item, movement) = StockItem::provision(
                product_id,
                sku,
                product_name,
                initial_quantity,
                reorder_threshold,
                utc_now,
            );
            if discontinued {
                // `product-discontinued` was handled before this event.
                item.mark_discontinued(utc_now);
            }
            db.insert_provisioned_stock(&item, movement.as_ref()).await
        })
        .await
    }
}

pub struct ProductPublishedIntegrationEventHandler;

impl ProductPublishedIntegrationEventHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        opening_stock: &DemoOpeningStock,
        ev: ProductPublishedIntegrationEvent,
    ) -> AppResult<()> {
        let (quantity, reorder_threshold) = opening_stock.for_sku(&ev.sku);
        ProvisionStockItemHandler::handle(
            db,
            clock,
            ev.product_id,
            &ev.sku,
            &ev.name,
            quantity,
            reorder_threshold,
        )
        .await
    }
}
