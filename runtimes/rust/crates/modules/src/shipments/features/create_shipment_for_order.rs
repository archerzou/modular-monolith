use crate::inventory::contracts::OrderStockReservedIntegrationEvent;
use crate::shipments::database::ShipmentsDb;
use crate::shipments::domain::Shipment;
use crate::shipments::domain::ShipmentItemInput;
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::kernel::Clock;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct CreateShipmentForOrderCommand {
    pub order_id: Uuid,
    pub customer_id: Option<Uuid>,
    pub order_number: String,
    pub recipient_name: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub items: Vec<ShipmentItemInput>,
}

pub struct CreateShipmentForOrderHandler;

impl CreateShipmentForOrderHandler {
    pub async fn handle(
        db: &ShipmentsDb,
        clock: &Clock,
        cmd: CreateShipmentForOrderCommand,
    ) -> AppResult<Uuid> {
        if let Some(existing) = db.get_shipment_by_order(cmd.order_id).await? {
            return Ok(existing.id);
        }
        let shipment = Shipment::create(
            cmd.order_id,
            cmd.order_number,
            cmd.recipient_name,
            cmd.shipping_street,
            cmd.shipping_city,
            cmd.shipping_country,
            cmd.shipping_postal_code,
            cmd.items,
            clock.utc_now(),
        );
        db.insert(&shipment, cmd.customer_id).await?;
        Ok(shipment.id)
    }
}

pub struct OrderStockReservedIntegrationEventHandler;

impl OrderStockReservedIntegrationEventHandler {
    pub async fn handle(
        db: &ShipmentsDb,
        clock: &Clock,
        ev: OrderStockReservedIntegrationEvent,
    ) -> AppResult<()> {
        let items = ev
            .reserved_items
            .into_iter()
            .map(|i| ShipmentItemInput {
                product_id: i.product_id,
                sku: i.sku,
                product_name: i.product_name,
                quantity: i.quantity,
            })
            .collect();
        CreateShipmentForOrderHandler::handle(
            db,
            clock,
            CreateShipmentForOrderCommand {
                order_id: ev.order_id,
                customer_id: ev.customer_id,
                order_number: ev.order_number,
                recipient_name: ev.recipient_name,
                shipping_street: ev.shipping_street,
                shipping_city: ev.shipping_city,
                shipping_country: ev.shipping_country,
                shipping_postal_code: ev.shipping_postal_code,
                items,
            },
        )
        .await
        .map(|_| ())
    }
}
