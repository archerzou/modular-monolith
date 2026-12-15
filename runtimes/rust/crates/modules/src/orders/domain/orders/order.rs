use chrono::{DateTime, Utc};
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use rust_decimal::Decimal;
use uuid::Uuid;

use super::{
    OrderCancelledDomainEvent, OrderErrors, OrderItem, OrderLineSnapshot, OrderPlacedDomainEvent,
    OrderStatus,
};

#[derive(Debug, Clone)]
pub struct Order {
    pub id: Uuid,
    pub order_number: String,
    pub customer_id: Uuid,
    pub customer_name: String,
    pub customer_email: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub currency: String,
    pub total_amount: Decimal,
    pub status: OrderStatus,
    pub carrier: Option<String>,
    pub tracking_code: Option<String>,
    pub rejection_reason: Option<String>,
    pub cancellation_reason: Option<String>,
    pub idempotency_key: Option<String>,
    pub fulfilment_started_at_utc: Option<DateTime<Utc>>,
    pub created_at_utc: DateTime<Utc>,
    pub updated_at_utc: DateTime<Utc>,
    pub items: Vec<OrderItem>,
    domain_events: Vec<DomainEventEnvelope>,
}

impl Order {
    #[allow(clippy::too_many_arguments)]
    pub fn create(
        customer_id: Uuid,
        customer_name: &str,
        recipient_name_override: Option<&str>,
        customer_email: &str,
        shipping_street: &str,
        shipping_city: &str,
        shipping_country: &str,
        shipping_postal_code: &str,
        currency: &str,
        line_snapshots: Vec<OrderLineSnapshot>,
        idempotency_key: Option<&str>,
        utc_now: DateTime<Utc>,
    ) -> AppResult<Self> {
        if line_snapshots.is_empty() {
            return Err(OrderErrors::empty_order());
        }

        let order_id = Uuid::now_v7();
        let simple_hex = order_id.simple().to_string().to_ascii_uppercase();
        let short_token = &simple_hex[20..];
        let order_number = format!("ORD-{}-{short_token}", utc_now.format("%Y%m%d"));

        let mut items = Vec::with_capacity(line_snapshots.len());
        let mut total = Decimal::ZERO;
        for line in &line_snapshots {
            let line_total = (line.unit_price * Decimal::from(line.quantity)).round_dp(2);
            total += line_total;
            items.push(OrderItem {
                id: Uuid::now_v7(),
                order_id,
                product_id: line.product_id,
                sku: line.sku.clone(),
                product_name: line.product_name.clone(),
                quantity: line.quantity,
                unit_price: line.unit_price,
                line_total,
            });
        }

        let clean_customer_name = customer_name.trim().to_string();
        let event_recipient = recipient_name_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| clean_customer_name.clone());

        let clean_email = customer_email.trim().to_ascii_lowercase();
        let clean_street = shipping_street.trim().to_string();
        let clean_city = shipping_city.trim().to_string();
        let clean_country = shipping_country.trim().to_string();
        let clean_postal = shipping_postal_code.trim().to_string();

        let ev = DomainEventEnvelope::new(
            OrderPlacedDomainEvent::EVENT_TYPE,
            utc_now,
            &OrderPlacedDomainEvent {
                order_id,
                order_number: order_number.clone(),
                customer_id,
                customer_name: clean_customer_name.clone(),
                recipient_name: Some(event_recipient),
                customer_email: clean_email.clone(),
                shipping_street: clean_street.clone(),
                shipping_city: clean_city.clone(),
                shipping_country: clean_country.clone(),
                shipping_postal_code: clean_postal.clone(),
                items: line_snapshots,
            },
        );

        Ok(Self {
            id: order_id,
            order_number,
            customer_id,
            customer_name: clean_customer_name,
            customer_email: clean_email,
            shipping_street: clean_street,
            shipping_city: clean_city,
            shipping_country: clean_country,
            shipping_postal_code: clean_postal,
            currency: currency.trim().to_ascii_uppercase(),
            total_amount: total.round_dp(2),
            status: OrderStatus::PendingStock,
            carrier: None,
            tracking_code: None,
            rejection_reason: None,
            cancellation_reason: None,
            idempotency_key: idempotency_key
                .map(str::trim)
                .filter(|k| !k.is_empty())
                .map(str::to_string),
            fulfilment_started_at_utc: None,
            created_at_utc: utc_now,
            updated_at_utc: utc_now,
            items,
            domain_events: vec![ev],
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate(
        id: Uuid,
        order_number: String,
        customer_id: Uuid,
        customer_name: String,
        customer_email: String,
        shipping_street: String,
        shipping_city: String,
        shipping_country: String,
        shipping_postal_code: String,
        currency: String,
        total_amount: Decimal,
        status: OrderStatus,
        carrier: Option<String>,
        tracking_code: Option<String>,
        rejection_reason: Option<String>,
        cancellation_reason: Option<String>,
        idempotency_key: Option<String>,
        fulfilment_started_at_utc: Option<DateTime<Utc>>,
        created_at_utc: DateTime<Utc>,
        updated_at_utc: DateTime<Utc>,
        items: Vec<OrderItem>,
    ) -> Self {
        Self {
            id,
            order_number,
            customer_id,
            customer_name,
            customer_email,
            shipping_street,
            shipping_city,
            shipping_country,
            shipping_postal_code,
            currency,
            total_amount,
            status,
            carrier,
            tracking_code,
            rejection_reason,
            cancellation_reason,
            idempotency_key,
            fulfilment_started_at_utc,
            created_at_utc,
            updated_at_utc,
            items,
            domain_events: Vec::new(),
        }
    }

    pub fn confirm_stock(&mut self, utc_now: DateTime<Utc>) {
        if self.status != OrderStatus::PendingStock {
            return;
        }
        self.status = OrderStatus::Confirmed;
        self.updated_at_utc = utc_now;
    }

    pub fn reject_no_stock(&mut self, reason: &str, utc_now: DateTime<Utc>) {
        if self.status != OrderStatus::PendingStock {
            return;
        }
        self.status = OrderStatus::StockRejected;
        self.rejection_reason = Some(reason.to_string());
        self.updated_at_utc = utc_now;
    }

    pub fn cancel(&mut self, reason: &str, utc_now: DateTime<Utc>) -> AppResult<()> {
        if !matches!(
            self.status,
            OrderStatus::PendingStock | OrderStatus::Confirmed
        ) {
            return Err(OrderErrors::cannot_cancel(self.status));
        }
        if self.fulfilment_started_at_utc.is_some() {
            return Err(OrderErrors::fulfilment_started());
        }
        let clean_reason = if reason.trim().is_empty() {
            "Customer requested cancellation".to_string()
        } else {
            reason.trim().to_string()
        };
        self.status = OrderStatus::Cancelled;
        self.cancellation_reason = Some(clean_reason.clone());
        self.updated_at_utc = utc_now;
        self.domain_events.push(DomainEventEnvelope::new(
            OrderCancelledDomainEvent::EVENT_TYPE,
            utc_now,
            &OrderCancelledDomainEvent {
                order_id: self.id,
                order_number: self.order_number.clone(),
                reason: clean_reason,
            },
        ));
        Ok(())
    }

    /// Records that the warehouse started picking, after which the order can no longer be cancelled.
    pub fn mark_fulfilment_started(&mut self, utc_now: DateTime<Utc>) {
        if self.fulfilment_started_at_utc.is_some() {
            return;
        }
        // A shipment exists only after stock was reserved, so this event can overtake
        // order-stock-reserved and find the order still PendingStock.
        if !matches!(
            self.status,
            OrderStatus::PendingStock | OrderStatus::Confirmed
        ) {
            return;
        }
        self.fulfilment_started_at_utc = Some(utc_now);
        self.updated_at_utc = utc_now;
    }

    pub fn mark_shipped(&mut self, carrier: &str, tracking_code: &str, utc_now: DateTime<Utc>) {
        match self.status {
            OrderStatus::Cancelled | OrderStatus::StockRejected => return,
            // shipment-delivered can overtake shipment-dispatched: the order stays Delivered and
            // only takes the carrier and tracking code it never got.
            OrderStatus::Delivered => {
                if self.carrier.is_some() {
                    return;
                }
            }
            _ => self.status = OrderStatus::Shipped,
        }
        self.carrier = Some(carrier.to_string());
        self.tracking_code = Some(tracking_code.to_string());
        self.updated_at_utc = utc_now;
    }

    pub fn mark_delivered(&mut self, utc_now: DateTime<Utc>) {
        // PendingStock is accepted because a shipment exists only after stock was reserved:
        // shipment-delivered can overtake order-stock-reserved.
        if !matches!(
            self.status,
            OrderStatus::PendingStock | OrderStatus::Confirmed | OrderStatus::Shipped
        ) {
            return;
        }
        self.status = OrderStatus::Delivered;
        self.updated_at_utc = utc_now;
    }

    pub fn take_domain_events(&mut self) -> Vec<DomainEventEnvelope> {
        std::mem::take(&mut self.domain_events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::orders::domain::Customer;

    #[test]
    fn order_state_machine_enforces_cancellation_and_fulfillment_transitions() {
        let now = Utc::now();
        let mut order = Order::create(
            Uuid::now_v7(),
            "Liam O'Connor",
            None,
            "buyer@example.com",
            "742 Evergreen Terrace",
            "Austin",
            "USA",
            "78701",
            "USD",
            vec![OrderLineSnapshot {
                product_id: Uuid::now_v7(),
                sku: "SW-TOR-400G".into(),
                product_name: "Switch".into(),
                quantity: 2,
                unit_price: Decimal::new(610000, 2),
            }],
            Some(" retry-1 "),
            now,
        )
        .expect("order created");
        assert_eq!(order.idempotency_key.as_deref(), Some("retry-1"));
        assert!(order.order_number.len() == "ORD-20261208-".len() + 12);

        assert_eq!(order.total_amount, Decimal::new(1220000, 2));
        assert!(order.order_number.starts_with("ORD-"));
        assert_eq!(order.take_domain_events().len(), 1);

        order.confirm_stock(now);
        assert_eq!(order.status, OrderStatus::Confirmed);

        order.mark_shipped("FedEx", "TRK-123", now);
        assert_eq!(order.status, OrderStatus::Shipped);
        assert!(order.cancel("too late", now).is_err());

        order.mark_delivered(now);
        assert_eq!(order.status, OrderStatus::Delivered);
    }

    #[test]
    fn order_and_customer_edge_cases_cover_all_branches() {
        let now = Utc::now();
        for (st, raw) in [
            (OrderStatus::PendingStock, "PendingStock"),
            (OrderStatus::Confirmed, "Confirmed"),
            (OrderStatus::Shipped, "Shipped"),
            (OrderStatus::Delivered, "Delivered"),
            (OrderStatus::StockRejected, "StockRejected"),
            (OrderStatus::Cancelled, "Cancelled"),
        ] {
            assert_eq!(st.as_str(), raw);
            assert_eq!(OrderStatus::parse(raw), st);
        }

        let mut customer = Customer::create(Uuid::now_v7(), " A@B.IO ", " Ada ", " Lovelace ", now);
        assert_eq!(customer.email, "a@b.io");
        assert_eq!(customer.full_name(), "Ada Lovelace");
        customer.update_name("Grace", "Hopper");
        assert_eq!(customer.full_name(), "Grace Hopper");

        // Empty order error
        assert!(Order::create(
            customer.id,
            "Grace Hopper",
            Some("Dock B"),
            &customer.email,
            "1 Main",
            "NYC",
            "US",
            "10001",
            "usd",
            vec![],
            None,
            now
        )
        .is_err());

        let mut o = Order::create(
            customer.id,
            "Grace Hopper",
            Some("Dock B"),
            &customer.email,
            "1 Main",
            "NYC",
            "US",
            "10001",
            "usd",
            vec![OrderLineSnapshot {
                product_id: Uuid::now_v7(),
                sku: "SKU-1".into(),
                product_name: "Item".into(),
                quantity: 1,
                unit_price: Decimal::new(5000, 2),
            }],
            Some("   "),
            now,
        )
        .expect("order");
        assert!(o.idempotency_key.is_none());
        let _ = o.take_domain_events();

        // cancel with empty reason uses default
        o.cancel("  ", now).expect("cancelled");
        assert_eq!(
            o.cancellation_reason.as_deref(),
            Some("Customer requested cancellation")
        );
        assert_eq!(o.take_domain_events().len(), 1);
        // Noops on cancelled order
        o.confirm_stock(now);
        o.reject_no_stock("ignored", now);
        o.mark_shipped("UPS", "TRK", now);
        o.mark_delivered(now);
        assert_eq!(o.status, OrderStatus::Cancelled);

        let mut rejected = Order::rehydrate(
            Uuid::now_v7(),
            "ORD-20261203-11111111".into(),
            customer.id,
            "Grace".into(),
            "a@b.io".into(),
            "1".into(),
            "NYC".into(),
            "US".into(),
            "10001".into(),
            "USD".into(),
            Decimal::new(5000, 2),
            OrderStatus::PendingStock,
            None,
            None,
            None,
            None,
            None,
            None,
            now,
            now,
            vec![],
        );
        rejected.reject_no_stock("Out of stock", now);
        assert_eq!(rejected.status, OrderStatus::StockRejected);
        assert_eq!(rejected.rejection_reason.as_deref(), Some("Out of stock"));

        let _ = OrderErrors::not_found(o.id);
        let _ = OrderErrors::customer_not_found(customer.id);
        let _ = OrderErrors::product_unavailable(Uuid::now_v7());
        let _ = OrderErrors::mixed_currencies();
        let _ = OrderErrors::idempotency_key_conflict();
    }

    #[test]
    fn order_cannot_be_cancelled_once_the_warehouse_started_fulfilment() {
        let now = Utc::now();
        let mut order = Order::create(
            Uuid::now_v7(),
            "Ada Lovelace",
            None,
            "ada@example.com",
            "1 Main",
            "London",
            "UK",
            "N1",
            "GBP",
            vec![OrderLineSnapshot {
                product_id: Uuid::now_v7(),
                sku: "SKU-1".into(),
                product_name: "Item".into(),
                quantity: 1,
                unit_price: Decimal::new(5000, 2),
            }],
            None,
            now,
        )
        .expect("order");
        order.confirm_stock(now);
        order.mark_fulfilment_started(now);
        let first = order.fulfilment_started_at_utc;
        order.mark_fulfilment_started(now + chrono::Duration::minutes(5));
        assert_eq!(order.fulfilment_started_at_utc, first);
        let err = order.cancel("too late", now).expect_err("refused");
        assert_eq!(err.code, "Orders.FulfilmentStarted");
        assert_eq!(order.status, OrderStatus::Confirmed);
    }

    /// A freshly placed order (`PendingStock`) whose placement event is already taken.
    fn pending_order(now: DateTime<Utc>) -> Order {
        let mut order = Order::create(
            Uuid::now_v7(),
            "Ada Lovelace",
            None,
            "ada@example.com",
            "1 Main",
            "London",
            "UK",
            "N1",
            "GBP",
            vec![OrderLineSnapshot {
                product_id: Uuid::now_v7(),
                sku: "SKU-1".into(),
                product_name: "Item".into(),
                quantity: 1,
                unit_price: Decimal::new(5000, 2),
            }],
            None,
            now,
        )
        .expect("order");
        let _ = order.take_domain_events();
        order
    }

    #[test]
    fn dispatched_after_delivered_keeps_the_order_delivered_and_stores_the_carrier() {
        let now = Utc::now();
        let dispatched_at = now + chrono::Duration::minutes(2);
        let mut order = pending_order(now);
        order.confirm_stock(now);

        order.mark_delivered(now + chrono::Duration::minutes(1));
        assert_eq!(order.status, OrderStatus::Delivered);
        assert_eq!(order.carrier, None);

        order.mark_shipped("DHL", "TRK-1", dispatched_at);
        assert_eq!(order.status, OrderStatus::Delivered);
        assert_eq!(order.carrier.as_deref(), Some("DHL"));
        assert_eq!(order.tracking_code.as_deref(), Some("TRK-1"));
        assert_eq!(order.updated_at_utc, dispatched_at);
        assert!(order.take_domain_events().is_empty());
    }

    #[test]
    fn delivered_and_dispatched_before_stock_confirmation_end_delivered_with_the_carrier() {
        let now = Utc::now();
        let delivered_at = now + chrono::Duration::minutes(1);
        let dispatched_at = now + chrono::Duration::minutes(2);
        let mut order = pending_order(now);

        order.mark_delivered(delivered_at);
        assert_eq!(order.status, OrderStatus::Delivered);
        assert_eq!(order.updated_at_utc, delivered_at);

        order.mark_shipped("DHL", "TRK-1", dispatched_at);
        order.confirm_stock(now + chrono::Duration::minutes(3));
        assert_eq!(order.status, OrderStatus::Delivered);
        assert_eq!(order.carrier.as_deref(), Some("DHL"));
        assert_eq!(order.tracking_code.as_deref(), Some("TRK-1"));
        assert_eq!(order.updated_at_utc, dispatched_at);
        assert!(order.take_domain_events().is_empty());
    }

    #[test]
    fn redelivered_dispatch_after_delivery_keeps_the_first_carrier_and_tracking_code() {
        let now = Utc::now();
        let delivered_at = now + chrono::Duration::minutes(2);
        let mut order = pending_order(now);
        order.confirm_stock(now);

        order.mark_shipped("DHL", "TRK-1", now + chrono::Duration::minutes(1));
        assert_eq!(order.status, OrderStatus::Shipped);
        order.mark_delivered(delivered_at);
        order.mark_shipped("UPS", "TRK-2", now + chrono::Duration::minutes(3));

        assert_eq!(order.status, OrderStatus::Delivered);
        assert_eq!(order.carrier.as_deref(), Some("DHL"));
        assert_eq!(order.tracking_code.as_deref(), Some("TRK-1"));
        assert_eq!(order.updated_at_utc, delivered_at);
    }

    #[test]
    fn fulfilment_started_before_stock_confirmation_blocks_cancellation() {
        let now = Utc::now();
        let started_at = now + chrono::Duration::minutes(1);
        let confirmed_at = now + chrono::Duration::minutes(2);
        let mut order = pending_order(now);

        order.mark_fulfilment_started(started_at);
        assert_eq!(order.status, OrderStatus::PendingStock);
        assert_eq!(order.fulfilment_started_at_utc, Some(started_at));
        assert_eq!(order.updated_at_utc, started_at);

        let err = order.cancel("too late", started_at).expect_err("refused");
        assert_eq!(err.code, "Orders.FulfilmentStarted");
        assert_eq!(order.status, OrderStatus::PendingStock);

        order.confirm_stock(confirmed_at);
        assert_eq!(order.status, OrderStatus::Confirmed);
        assert_eq!(order.fulfilment_started_at_utc, Some(started_at));

        order.mark_fulfilment_started(now + chrono::Duration::minutes(3));
        assert_eq!(order.fulfilment_started_at_utc, Some(started_at));
        assert_eq!(order.updated_at_utc, confirmed_at);
        assert!(order.take_domain_events().is_empty());
    }

    #[test]
    fn cancelled_and_stock_rejected_orders_ignore_shipment_events() {
        let now = Utc::now();
        let closed_at = now + chrono::Duration::minutes(1);
        let later = now + chrono::Duration::minutes(2);

        let mut cancelled = pending_order(now);
        cancelled
            .cancel("Changed my mind", closed_at)
            .expect("cancelled");
        let _ = cancelled.take_domain_events();
        let mut rejected = pending_order(now);
        rejected.reject_no_stock("Out of stock", closed_at);

        for (mut order, status) in [
            (cancelled, OrderStatus::Cancelled),
            (rejected, OrderStatus::StockRejected),
        ] {
            order.mark_fulfilment_started(later);
            order.mark_shipped("DHL", "TRK-1", later);
            order.mark_delivered(later);

            assert_eq!(order.status, status);
            assert_eq!(order.fulfilment_started_at_utc, None);
            assert_eq!(order.carrier, None);
            assert_eq!(order.tracking_code, None);
            assert_eq!(order.updated_at_utc, closed_at);
            assert!(order.take_domain_events().is_empty());
        }
    }
}
