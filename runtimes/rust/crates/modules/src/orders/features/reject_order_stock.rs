use crate::inventory::contracts::OrderStockRejectedIntegrationEvent;
use crate::orders::database::OrdersDb;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct RejectOrderStockHandler;

impl RejectOrderStockHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        order_id: Uuid,
        reason: &str,
    ) -> AppResult<()> {
        db.apply_saga_change(order_id, |order| {
            order.reject_no_stock(reason, clock.utc_now());
        })
        .await
    }
}

pub struct OrderStockRejectedIntegrationEventHandler;

impl OrderStockRejectedIntegrationEventHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: OrderStockRejectedIntegrationEvent,
    ) -> AppResult<()> {
        RejectOrderStockHandler::handle(db, clock, ev.order_id, &ev.reason).await
    }
}
