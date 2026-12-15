use crate::orders::database::OrdersDb;
use crate::shipments::contracts::ShipmentDeliveredIntegrationEvent;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct MarkOrderDeliveredHandler;

impl MarkOrderDeliveredHandler {
    pub async fn handle(db: &OrdersDb, clock: &Clock, order_id: Uuid) -> AppResult<()> {
        db.apply_saga_change(order_id, |order| order.mark_delivered(clock.utc_now()))
            .await
    }
}

pub struct ShipmentDeliveredIntegrationEventHandler;

impl ShipmentDeliveredIntegrationEventHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: ShipmentDeliveredIntegrationEvent,
    ) -> AppResult<()> {
        MarkOrderDeliveredHandler::handle(db, clock, ev.order_id).await
    }
}
