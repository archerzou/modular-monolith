use crate::inventory::database::InventoryDb;
use crate::inventory::domain::ReservationStatus;
use crate::inventory::domain::StockItem;
use crate::orders::contracts::OrderCancelledIntegrationEvent;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct ReleaseOrderStockHandler;

impl ReleaseOrderStockHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        order_id: Uuid,
        order_number: &str,
    ) -> AppResult<()> {
        let Some(mut reservation) = db.get_reservation_by_order_id(order_id).await? else {
            return Ok(());
        };
        if reservation.status != ReservationStatus::Reserved {
            return Ok(());
        }

        let utc_now = clock.utc_now();
        let mut product_ids: Vec<Uuid> = reservation.lines.iter().map(|l| l.product_id).collect();
        product_ids.sort();
        product_ids.dedup();

        let mut locked_items = db.get_by_product_ids_for_update(&product_ids).await?;
        if !reservation.mark_released(utc_now) {
            return Ok(());
        }

        let mut movements = Vec::new();
        let mut events = Vec::new();
        for line in &reservation.lines {
            if let Some(stock_item) = locked_items.get_mut(&line.product_id) {
                let mov = stock_item.release_reservation(line.quantity, order_number, utc_now);
                movements.push(mov);
                events.extend(stock_item.take_domain_events());
            }
        }
        events.extend(reservation.take_domain_events());

        let updated_items: Vec<StockItem> = product_ids
            .iter()
            .filter_map(|id| locked_items.remove(id))
            .collect();

        db.update_existing_reservation_atomic(&updated_items, &movements, &reservation, &events)
            .await
    }
}

pub struct OrderCancelledIntegrationEventHandler;

impl OrderCancelledIntegrationEventHandler {
    pub async fn handle(
        db: &InventoryDb,
        clock: &Clock,
        ev: OrderCancelledIntegrationEvent,
    ) -> AppResult<()> {
        ReleaseOrderStockHandler::handle(db, clock, ev.order_id, &ev.order_number).await
    }
}
