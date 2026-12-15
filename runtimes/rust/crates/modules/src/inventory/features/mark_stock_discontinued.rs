use crate::catalog::contracts::ProductDiscontinuedIntegrationEvent;
use crate::inventory::database::lock_product_and_track_discontinuation;
use crate::inventory::database::InventoryDb;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct MarkStockDiscontinuedHandler;

impl MarkStockDiscontinuedHandler {
    pub async fn handle(db: &InventoryDb, clock: &Clock, product_id: Uuid) -> AppResult<()> {
        db.in_tx(async {
            // Recorded even without a stock item: `product-published` may be handled after this event.
            lock_product_and_track_discontinuation(product_id, true).await?;
            let Some(mut item) = db.get_by_product_id(product_id).await? else {
                return Ok(());
            };
            item.mark_discontinued(clock.utc_now());
            let events = item.take_domain_events();
            db.update_stock_with_movement(&item, None, &events).await
        })
        .await
    }
}

pub struct ProductDiscontinuedIntegrationEventHandler;

impl ProductDiscontinuedIntegrationEventHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        ev: ProductDiscontinuedIntegrationEvent,
    ) -> AppResult<()> {
        MarkStockDiscontinuedHandler::handle(db, clock, ev.product_id).await
    }
}
