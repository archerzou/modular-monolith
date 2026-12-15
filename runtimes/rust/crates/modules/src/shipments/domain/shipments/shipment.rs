use chrono::{DateTime, Utc};
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use uuid::Uuid;

use super::{
    ShipmentDeliveredDomainEvent, ShipmentDispatchedDomainEvent, ShipmentErrors,
    ShipmentFulfilmentStartedDomainEvent, ShipmentItem, ShipmentItemInput, ShipmentStatus,
};

#[derive(Debug, Clone)]
pub struct Shipment {
    pub id: Uuid,
    pub shipment_number: String,
    pub order_id: Uuid,
    pub order_number: String,
    pub recipient_name: String,
    pub shipping_street: String,
    pub shipping_city: String,
    pub shipping_country: String,
    pub shipping_postal_code: String,
    pub status: ShipmentStatus,
    pub carrier: Option<String>,
    pub tracking_code: Option<String>,
    pub created_at_utc: DateTime<Utc>,
    pub updated_at_utc: DateTime<Utc>,
    pub dispatched_at_utc: Option<DateTime<Utc>>,
    pub delivered_at_utc: Option<DateTime<Utc>>,
    pub items: Vec<ShipmentItem>,
    domain_events: Vec<DomainEventEnvelope>,
}

impl Shipment {
    #[allow(clippy::too_many_arguments)]
    pub fn create(
        order_id: Uuid,
        order_number: String,
        recipient_name: String,
        shipping_street: String,
        shipping_city: String,
        shipping_country: String,
        shipping_postal_code: String,
        items_input: Vec<ShipmentItemInput>,
        utc_now: DateTime<Utc>,
    ) -> Self {
        let id = Uuid::now_v7();
        let simple_hex = id.simple().to_string().to_ascii_uppercase();
        let shipment_number = format!("SHP-{}-{}", utc_now.format("%Y%m%d"), &simple_hex[20..]);

        let items = items_input
            .into_iter()
            .map(|i| ShipmentItem {
                id: Uuid::now_v7(),
                shipment_id: id,
                product_id: i.product_id,
                sku: i.sku,
                product_name: i.product_name,
                quantity: i.quantity,
            })
            .collect();

        Self {
            id,
            shipment_number,
            order_id,
            order_number,
            recipient_name,
            shipping_street,
            shipping_city,
            shipping_country,
            shipping_postal_code,
            status: ShipmentStatus::Pending,
            carrier: None,
            tracking_code: None,
            created_at_utc: utc_now,
            updated_at_utc: utc_now,
            dispatched_at_utc: None,
            delivered_at_utc: None,
            items,
            domain_events: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate(
        id: Uuid,
        shipment_number: String,
        order_id: Uuid,
        order_number: String,
        recipient_name: String,
        shipping_street: String,
        shipping_city: String,
        shipping_country: String,
        shipping_postal_code: String,
        status: ShipmentStatus,
        carrier: Option<String>,
        tracking_code: Option<String>,
        created_at_utc: DateTime<Utc>,
        updated_at_utc: DateTime<Utc>,
        dispatched_at_utc: Option<DateTime<Utc>>,
        delivered_at_utc: Option<DateTime<Utc>>,
        items: Vec<ShipmentItem>,
    ) -> Self {
        Self {
            id,
            shipment_number,
            order_id,
            order_number,
            recipient_name,
            shipping_street,
            shipping_city,
            shipping_country,
            shipping_postal_code,
            status,
            carrier,
            tracking_code,
            created_at_utc,
            updated_at_utc,
            dispatched_at_utc,
            delivered_at_utc,
            items,
            domain_events: Vec::new(),
        }
    }

    /// The first move out of `Pending` tells Orders the warehouse has started, so the order can no
    /// longer be cancelled while its stock is being picked.
    fn raise_fulfilment_started(&mut self, utc_now: DateTime<Utc>) {
        if self.status != ShipmentStatus::Pending {
            return;
        }
        self.domain_events.push(DomainEventEnvelope::new(
            ShipmentFulfilmentStartedDomainEvent::EVENT_TYPE,
            utc_now,
            &ShipmentFulfilmentStartedDomainEvent {
                shipment_id: self.id,
                shipment_number: self.shipment_number.clone(),
                order_id: self.order_id,
            },
        ));
    }

    pub fn start_picking(&mut self, utc_now: DateTime<Utc>) -> AppResult<()> {
        if self.status != ShipmentStatus::Pending {
            return Err(ShipmentErrors::invalid_transition(
                self.status,
                "start-picking",
            ));
        }
        self.raise_fulfilment_started(utc_now);
        self.status = ShipmentStatus::Picking;
        self.updated_at_utc = utc_now;
        Ok(())
    }

    pub fn mark_packed(&mut self, utc_now: DateTime<Utc>) -> AppResult<()> {
        if !matches!(
            self.status,
            ShipmentStatus::Pending | ShipmentStatus::Picking
        ) {
            return Err(ShipmentErrors::invalid_transition(
                self.status,
                "mark-packed",
            ));
        }
        self.raise_fulfilment_started(utc_now);
        self.status = ShipmentStatus::Packed;
        self.updated_at_utc = utc_now;
        Ok(())
    }

    pub fn dispatch(
        &mut self,
        carrier: &str,
        tracking_code: Option<&str>,
        utc_now: DateTime<Utc>,
    ) -> AppResult<()> {
        if !matches!(
            self.status,
            ShipmentStatus::Pending | ShipmentStatus::Picking | ShipmentStatus::Packed
        ) {
            return Err(ShipmentErrors::invalid_transition(self.status, "dispatch"));
        }

        let clean_carrier = if carrier.trim().is_empty() {
            "DHL Express".to_string()
        } else {
            carrier.trim().to_string()
        };

        let resolved_tracking = match tracking_code.map(str::trim).filter(|s| !s.is_empty()) {
            Some(code) => code.to_ascii_uppercase(),
            None => {
                let hex = self.id.simple().to_string().to_ascii_uppercase();
                format!("TRK-{}", &hex[20..])
            }
        };

        self.raise_fulfilment_started(utc_now);
        self.status = ShipmentStatus::Dispatched;
        self.carrier = Some(clean_carrier.clone());
        self.tracking_code = Some(resolved_tracking.clone());
        self.dispatched_at_utc = Some(utc_now);
        self.updated_at_utc = utc_now;

        self.domain_events.push(DomainEventEnvelope::new(
            ShipmentDispatchedDomainEvent::EVENT_TYPE,
            utc_now,
            &ShipmentDispatchedDomainEvent {
                shipment_id: self.id,
                shipment_number: self.shipment_number.clone(),
                order_id: self.order_id,
                carrier: clean_carrier,
                tracking_code: resolved_tracking,
            },
        ));
        Ok(())
    }

    pub fn confirm_delivery(&mut self, utc_now: DateTime<Utc>) -> AppResult<()> {
        if self.status != ShipmentStatus::Dispatched {
            return Err(ShipmentErrors::invalid_transition(
                self.status,
                "confirm-delivery",
            ));
        }
        self.status = ShipmentStatus::Delivered;
        self.delivered_at_utc = Some(utc_now);
        self.updated_at_utc = utc_now;

        self.domain_events.push(DomainEventEnvelope::new(
            ShipmentDeliveredDomainEvent::EVENT_TYPE,
            utc_now,
            &ShipmentDeliveredDomainEvent {
                shipment_id: self.id,
                shipment_number: self.shipment_number.clone(),
                order_id: self.order_id,
                delivered_at_utc: utc_now,
            },
        ));
        Ok(())
    }

    pub fn cancel_before_dispatch(&mut self, utc_now: DateTime<Utc>) -> AppResult<()> {
        if self.status == ShipmentStatus::Cancelled {
            return Ok(());
        }
        if matches!(
            self.status,
            ShipmentStatus::Dispatched | ShipmentStatus::Delivered
        ) {
            return Err(ShipmentErrors::invalid_transition(self.status, "cancel"));
        }
        self.status = ShipmentStatus::Cancelled;
        self.updated_at_utc = utc_now;
        Ok(())
    }

    pub fn take_domain_events(&mut self) -> Vec<DomainEventEnvelope> {
        std::mem::take(&mut self.domain_events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shipment_lifecycle_enforces_pick_pack_dispatch_and_deliver_rules() {
        let now = Utc::now();
        let mut s = Shipment::create(
            Uuid::now_v7(),
            "ORD-20261203-AAAAAAAA".into(),
            "Liam O'Connor".into(),
            "100 Main".into(),
            "Austin".into(),
            "USA".into(),
            "78701".into(),
            vec![],
            now,
        );
        assert!(s.confirm_delivery(now).is_err());
        s.start_picking(now).expect("picking");
        s.mark_packed(now).expect("packed");
        s.dispatch("FedEx", None, now).expect("dispatched");
        assert!(s.tracking_code.as_deref().unwrap().starts_with("TRK-"));
        assert!(s.cancel_before_dispatch(now).is_err());
        s.confirm_delivery(now).expect("delivered");
        // Fulfilment started (once, on leaving Pending), dispatched, delivered.
        let events = s.take_domain_events();
        assert_eq!(events.len(), 3);
        assert_eq!(
            events[0].event_type,
            ShipmentFulfilmentStartedDomainEvent::EVENT_TYPE
        );
        assert_eq!(s.tracking_code.as_deref().map(str::len), Some(16));
    }

    #[test]
    fn shipment_edge_cases_status_parsing_and_cancellation_cover_all_branches() {
        let now = Utc::now();
        for (st, raw) in [
            (ShipmentStatus::Pending, "Pending"),
            (ShipmentStatus::Picking, "Picking"),
            (ShipmentStatus::Packed, "Packed"),
            (ShipmentStatus::Dispatched, "Dispatched"),
            (ShipmentStatus::Delivered, "Delivered"),
            (ShipmentStatus::Cancelled, "Cancelled"),
        ] {
            assert_eq!(st.as_str(), raw);
            assert_eq!(ShipmentStatus::parse(raw), st);
        }

        let mut s = Shipment::create(
            Uuid::now_v7(),
            "ORD-20261203-BBBBBBBB".into(),
            "Buyer".into(),
            "1 Main".into(),
            "NYC".into(),
            "US".into(),
            "10001".into(),
            vec![ShipmentItemInput {
                product_id: Uuid::now_v7(),
                sku: "SKU-1".into(),
                product_name: "Item".into(),
                quantity: 2,
            }],
            now,
        );
        // Cancel before dispatch works and is idempotent
        s.cancel_before_dispatch(now).expect("cancelled");
        s.cancel_before_dispatch(now).expect("idempotent cancel");
        assert!(s.start_picking(now).is_err());
        assert!(s.mark_packed(now).is_err());
        assert!(s.dispatch("DHL", None, now).is_err());

        let mut rehydrated = Shipment::rehydrate(
            Uuid::now_v7(),
            "SHP-20261203-11111111".into(),
            Uuid::now_v7(),
            "ORD-1".into(),
            "Buyer".into(),
            "1".into(),
            "NYC".into(),
            "US".into(),
            "10001".into(),
            ShipmentStatus::Pending,
            None,
            None,
            now,
            now,
            None,
            None,
            vec![],
        );
        // Empty carrier defaults to "DHL Express", explicit tracking code uppercased
        rehydrated
            .dispatch("   ", Some(" trk-custom-9 "), now)
            .expect("dispatched");
        assert_eq!(rehydrated.carrier.as_deref(), Some("DHL Express"));
        assert_eq!(rehydrated.tracking_code.as_deref(), Some("TRK-CUSTOM-9"));

        let _ = ShipmentErrors::not_found(rehydrated.id);
    }
}
