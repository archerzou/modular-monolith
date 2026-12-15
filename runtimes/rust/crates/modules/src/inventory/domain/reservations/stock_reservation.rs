use chrono::{DateTime, Utc};
use modular_monolith_common::domain::DomainEventEnvelope;
use uuid::Uuid;

use super::{
    OrderStockRejectedDomainEvent, OrderStockReservedDomainEvent, ReservationStatus,
    ReservedLineSnapshot, StockReservationLine,
};

#[derive(Debug, Clone)]
pub struct StockReservation {
    pub id: Uuid,
    pub order_id: Uuid,
    pub order_number: String,
    pub recipient_name: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub status: ReservationStatus,
    pub rejection_reason: Option<String>,
    pub created_at_utc: DateTime<Utc>,
    pub updated_at_utc: DateTime<Utc>,
    pub lines: Vec<StockReservationLine>,
    domain_events: Vec<DomainEventEnvelope>,
}

impl StockReservation {
    #[allow(clippy::too_many_arguments)]
    pub fn create_reserved(
        order_id: Uuid,
        customer_id: Option<Uuid>,
        order_number: String,
        recipient_name: String,
        shipping_street: String,
        shipping_city: String,
        shipping_country: String,
        shipping_postal_code: String,
        items: Vec<ReservedLineSnapshot>,
        utc_now: DateTime<Utc>,
    ) -> Self {
        let id = Uuid::now_v7();
        let lines = items
            .iter()
            .map(|i| StockReservationLine {
                id: Uuid::now_v7(),
                stock_reservation_id: id,
                product_id: i.product_id,
                sku: i.sku.clone(),
                product_name: i.product_name.clone(),
                quantity: i.quantity,
            })
            .collect();

        let ev = DomainEventEnvelope::new(
            OrderStockReservedDomainEvent::EVENT_TYPE,
            utc_now,
            &OrderStockReservedDomainEvent {
                order_id,
                customer_id,
                order_number: order_number.clone(),
                recipient_name: recipient_name.clone(),
                shipping_street: shipping_street.clone(),
                shipping_city: shipping_city.clone(),
                shipping_country: shipping_country.clone(),
                shipping_postal_code: shipping_postal_code.clone(),
                reserved_items: items,
            },
        );

        Self {
            id,
            order_id,
            order_number,
            recipient_name,
            shipping_street,
            shipping_city,
            shipping_country,
            shipping_postal_code,
            status: ReservationStatus::Reserved,
            rejection_reason: None,
            created_at_utc: utc_now,
            updated_at_utc: utc_now,
            lines,
            domain_events: vec![ev],
        }
    }

    pub fn create_rejected(
        order_id: Uuid,
        order_number: String,
        recipient_name: String,
        reason: String,
        utc_now: DateTime<Utc>,
    ) -> Self {
        let ev = DomainEventEnvelope::new(
            OrderStockRejectedDomainEvent::EVENT_TYPE,
            utc_now,
            &OrderStockRejectedDomainEvent {
                order_id,
                order_number: order_number.clone(),
                reason: reason.clone(),
            },
        );
        Self {
            id: Uuid::now_v7(),
            order_id,
            order_number,
            recipient_name,
            shipping_street: String::new(),
            shipping_city: String::new(),
            shipping_country: String::new(),
            shipping_postal_code: String::new(),
            status: ReservationStatus::Rejected,
            rejection_reason: Some(reason),
            created_at_utc: utc_now,
            updated_at_utc: utc_now,
            lines: Vec::new(),
            domain_events: vec![ev],
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate(
        id: Uuid,
        order_id: Uuid,
        order_number: String,
        recipient_name: String,
        shipping_street: String,
        shipping_city: String,
        shipping_country: String,
        shipping_postal_code: String,
        status: ReservationStatus,
        rejection_reason: Option<String>,
        created_at_utc: DateTime<Utc>,
        updated_at_utc: DateTime<Utc>,
        lines: Vec<StockReservationLine>,
    ) -> Self {
        Self {
            id,
            order_id,
            order_number,
            recipient_name,
            shipping_street,
            shipping_city,
            shipping_country,
            shipping_postal_code,
            status,
            rejection_reason,
            created_at_utc,
            updated_at_utc,
            lines,
            domain_events: Vec::new(),
        }
    }

    pub fn mark_released(&mut self, utc_now: DateTime<Utc>) -> bool {
        if self.status != ReservationStatus::Reserved {
            return false;
        }
        self.status = ReservationStatus::Released;
        self.updated_at_utc = utc_now;
        true
    }

    /// Commits a reserved order on dispatch. A released one is committed too: the warehouse started
    /// before the cancellation landed, so the goods left even though the hold was given back.
    pub fn mark_committed(&mut self, utc_now: DateTime<Utc>) -> bool {
        if !matches!(
            self.status,
            ReservationStatus::Reserved | ReservationStatus::Released
        ) {
            return false;
        }
        self.status = ReservationStatus::Committed;
        self.updated_at_utc = utc_now;
        true
    }

    pub fn take_domain_events(&mut self) -> Vec<DomainEventEnvelope> {
        std::mem::take(&mut self.domain_events)
    }
}
