use crate::inventory::contracts::OrderStockReservedIntegrationEvent;
use crate::orders::database::OrdersDb;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct ConfirmOrderStockHandler;

impl ConfirmOrderStockHandler {
    pub async fn handle(db: &OrdersDb, clock: &Clock, order_id: Uuid) -> AppResult<()> {
        db.apply_saga_change(order_id, |order| order.confirm_stock(clock.utc_now()))
            .await
    }
}

pub struct OrderStockReservedIntegrationEventHandler;

impl OrderStockReservedIntegrationEventHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: OrderStockReservedIntegrationEvent,
    ) -> AppResult<()> {
        ConfirmOrderStockHandler::handle(db, clock, ev.order_id).await
    }
}
