use crate::orders::contracts::OrderCancelledIntegrationEvent;
use crate::shipments::database::ShipmentsDb;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

pub struct CancelShipmentByOrderHandler;

impl CancelShipmentByOrderHandler {
    pub async fn handle(db: &ShipmentsDb, clock: &Clock, order_id: Uuid) -> AppResult<()> {
        db.in_tx(async {
            // Locked, so a concurrent dispatch either commits first and is seen here, or waits.
            let Some(mut shipment) = db.get_shipment_by_order_for_update(order_id).await? else {
                return Ok(());
            };
            if shipment.cancel_before_dispatch(clock.utc_now()).is_err() {
                // If already dispatched or delivered, keep shipment active and preserve warehouse integrity.
                return Ok(());
            }
            let events = shipment.take_domain_events();
            db.update(&shipment, &events).await
        })
        .await
    }
}

pub struct OrderCancelledIntegrationEventHandler;

impl OrderCancelledIntegrationEventHandler {
    pub async fn handle(
        db: &ShipmentsDb,
        clock: &Clock,
        ev: OrderCancelledIntegrationEvent,
    ) -> AppResult<()> {
        CancelShipmentByOrderHandler::handle(db, clock, ev.order_id).await
    }
}
