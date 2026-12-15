use crate::orders::database::OrdersDb;
use crate::shipments::contracts::ShipmentDispatchedIntegrationEvent;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct MarkOrderShippedHandler;

impl MarkOrderShippedHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        order_id: Uuid,
        carrier: &str,
        tracking_code: &str,
    ) -> AppResult<()> {
        db.apply_saga_change(order_id, |order| {
            order.mark_shipped(carrier, tracking_code, clock.utc_now());
        })
        .await
    }
}

pub struct ShipmentDispatchedIntegrationEventHandler;

impl ShipmentDispatchedIntegrationEventHandler {
    pub async fn handle(
        db: &OrdersDb,
        clock: &Clock,
        ev: ShipmentDispatchedIntegrationEvent,
    ) -> AppResult<()> {
        MarkOrderShippedHandler::handle(db, clock, ev.order_id, &ev.carrier, &ev.tracking_code)
            .await
    }
}
