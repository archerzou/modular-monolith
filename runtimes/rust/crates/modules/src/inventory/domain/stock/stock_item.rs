use chrono::{DateTime, Utc};
use modular_monolith_common::domain::AppResult;
use modular_monolith_common::domain::DomainEventEnvelope;
use uuid::Uuid;

use crate::inventory::domain::InventoryErrors;

use super::{LowStockDetectedDomainEvent, StockMovement, StockMovementType};

#[derive(Debug, Clone)]
pub struct StockItem {
    pub id: Uuid,
    pub product_id: Uuid,
    pub sku: String,
    pub version: Option<String>,
    pub product_name: String,
    pub quantity_on_hand: i32,
    pub quantity_reserved: i32,
    pub reorder_threshold: i32,
    pub is_discontinued: bool,
    pub updated_at_utc: DateTime<Utc>,
    domain_events: Vec<DomainEventEnvelope>,
}

impl StockItem {
    pub fn available_quantity(&self) -> i32 {
        self.quantity_on_hand - self.quantity_reserved
    }

    pub fn provision(
        product_id: Uuid,
        sku: &str,
        product_name: &str,
        initial_quantity: i32,
        reorder_threshold: i32,
        utc_now: DateTime<Utc>,
    ) -> (Self, Option<StockMovement>) {
        let safe_initial = initial_quantity.max(0);
        let id = Uuid::now_v7();
        let clean_sku = sku.trim().to_ascii_uppercase();
        let item = Self {
            id,
            product_id,
            sku: clean_sku.clone(),
            version: None,
            product_name: product_name.trim().to_string(),
            quantity_on_hand: safe_initial,
            quantity_reserved: 0,
            reorder_threshold: reorder_threshold.max(0),
            is_discontinued: false,
            updated_at_utc: utc_now,
            domain_events: Vec::new(),
        };
        let movement = if safe_initial > 0 {
            Some(StockMovement::create(
                id,
                product_id,
                &clean_sku,
                StockMovementType::InitialStock,
                safe_initial,
                "Opening stock".to_string(),
                utc_now,
            ))
        } else {
            None
        };
        (item, movement)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn rehydrate(
        id: Uuid,
        product_id: Uuid,
        sku: String,
        product_name: String,
        quantity_on_hand: i32,
        quantity_reserved: i32,
        reorder_threshold: i32,
        is_discontinued: bool,
        updated_at_utc: DateTime<Utc>,
    ) -> Self {
        Self {
            id,
            product_id,
            sku,
            version: None,
            product_name,
            quantity_on_hand,
            quantity_reserved,
            reorder_threshold,
            is_discontinued,
            updated_at_utc,
            domain_events: Vec::new(),
        }
    }

    pub fn restock(
        &mut self,
        quantity: i32,
        reference: &str,
        utc_now: DateTime<Utc>,
    ) -> AppResult<StockMovement> {
        if self.is_discontinued {
            return Err(InventoryErrors::discontinued_restock_forbidden());
        }
        if quantity <= 0 {
            return Err(InventoryErrors::invalid_quantity());
        }
        self.quantity_on_hand = self
            .quantity_on_hand
            .checked_add(quantity)
            .ok_or_else(InventoryErrors::stock_capacity_exceeded)?;
        self.updated_at_utc = utc_now;
        let clean_ref = if reference.trim().is_empty() {
            "Manual warehouse restock".to_string()
        } else {
            reference.trim().to_string()
        };
        Ok(StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Restock,
            quantity,
            clean_ref,
            utc_now,
        ))
    }

    pub fn adjust(
        &mut self,
        quantity_delta: i32,
        new_reorder_threshold: Option<i32>,
        reason: &str,
        utc_now: DateTime<Utc>,
    ) -> AppResult<StockMovement> {
        let projected_on_hand = self
            .quantity_on_hand
            .checked_add(quantity_delta)
            .ok_or_else(InventoryErrors::stock_capacity_exceeded)?;
        if projected_on_hand < self.quantity_reserved {
            return Err(InventoryErrors::negative_on_hand());
        }
        self.quantity_on_hand = projected_on_hand;
        if let Some(th) = new_reorder_threshold {
            self.reorder_threshold = th.max(0);
        }
        self.updated_at_utc = utc_now;
        self.check_low_stock_threshold(utc_now);

        let clean_reason = if reason.trim().is_empty() {
            "Inventory cycle count adjustment".to_string()
        } else {
            reason.trim().to_string()
        };
        Ok(StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Adjustment,
            quantity_delta,
            clean_reason,
            utc_now,
        ))
    }

    pub fn reserve(
        &mut self,
        quantity: i32,
        order_number: &str,
        utc_now: DateTime<Utc>,
    ) -> AppResult<StockMovement> {
        if quantity <= 0 {
            return Err(InventoryErrors::invalid_quantity());
        }
        if self.available_quantity() < quantity {
            return Err(InventoryErrors::insufficient_stock(
                &self.sku,
                quantity,
                self.available_quantity(),
            ));
        }
        self.quantity_reserved += quantity;
        self.updated_at_utc = utc_now;
        self.check_low_stock_threshold(utc_now);

        Ok(StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Reserved,
            -quantity,
            format!("Reserved for order {order_number}"),
            utc_now,
        ))
    }

    pub fn release_reservation(
        &mut self,
        quantity: i32,
        order_number: &str,
        utc_now: DateTime<Utc>,
    ) -> StockMovement {
        let released = self.quantity_reserved.min(quantity.max(0));
        self.quantity_reserved -= released;
        self.updated_at_utc = utc_now;
        StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Released,
            released,
            format!("Released from cancelled order {order_number}"),
            utc_now,
        )
    }

    pub fn commit_dispatch(
        &mut self,
        quantity: i32,
        shipment_number: &str,
        utc_now: DateTime<Utc>,
    ) -> StockMovement {
        let committed = self.quantity_reserved.min(quantity.max(0));
        self.quantity_reserved -= committed;
        self.quantity_on_hand = (self.quantity_on_hand - committed).max(0);
        self.updated_at_utc = utc_now;
        StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Dispatched,
            -committed,
            format!("Dispatched in shipment {shipment_number}"),
            utc_now,
        )
    }

    /// Takes shipped units off the shelf when their reservation was already released, without touching
    /// what other orders hold reserved.
    pub fn dispatch_released(
        &mut self,
        quantity: i32,
        shipment_number: &str,
        utc_now: DateTime<Utc>,
    ) -> StockMovement {
        let dispatched = quantity.min(self.quantity_on_hand).max(0);
        self.quantity_on_hand -= dispatched;
        self.updated_at_utc = utc_now;
        StockMovement::create(
            self.id,
            self.product_id,
            &self.sku,
            StockMovementType::Dispatched,
            -dispatched,
            format!("Dispatched in shipment {shipment_number} after its order was cancelled"),
            utc_now,
        )
    }

    pub fn mark_discontinued(&mut self, utc_now: DateTime<Utc>) {
        self.is_discontinued = true;
        self.updated_at_utc = utc_now;
    }

    fn check_low_stock_threshold(&mut self, utc_now: DateTime<Utc>) {
        if self.available_quantity() <= self.reorder_threshold && !self.is_discontinued {
            self.domain_events.push(DomainEventEnvelope::new(
                LowStockDetectedDomainEvent::EVENT_TYPE,
                utc_now,
                &LowStockDetectedDomainEvent {
                    product_id: self.product_id,
                    sku: self.sku.clone(),
                    product_name: self.product_name.clone(),
                    available_quantity: self.available_quantity(),
                    reorder_threshold: self.reorder_threshold,
                },
            ));
        }
    }

    pub fn take_domain_events(&mut self) -> Vec<DomainEventEnvelope> {
        std::mem::take(&mut self.domain_events)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::inventory::domain::{ReservationStatus, ReservedLineSnapshot, StockReservation};
    use modular_monolith_common::domain::ErrorType;

    #[test]
    fn dispatching_a_released_order_takes_only_on_hand_stock() {
        let now = Utc::now();
        let (mut item, _) = StockItem::provision(Uuid::now_v7(), "SKU-R", "Released", 5, 1, now);
        item.reserve(2, "ORD-OTHER", now).expect("reserved");
        let movement = item.dispatch_released(3, "SHP-1", now);
        assert_eq!(item.quantity_on_hand, 2);
        assert_eq!(item.quantity_reserved, 2);
        assert_eq!(movement.quantity_delta, -3);
        assert_eq!(
            movement.reference,
            "Dispatched in shipment SHP-1 after its order was cancelled"
        );
        let capped = item.dispatch_released(10, "SHP-2", now);
        assert_eq!(capped.quantity_delta, -2);
        assert_eq!(item.quantity_on_hand, 0);
    }

    #[test]
    fn stock_item_reserve_release_and_commit_enforce_available_bounds() {
        let now = Utc::now();
        let (mut item, init_mov) =
            StockItem::provision(Uuid::now_v7(), "GPU-H200", "Tensor GPU", 5, 2, now);
        assert!(init_mov.is_some());
        assert_eq!(item.available_quantity(), 5);

        item.reserve(3, "ORD-1", now).expect("reserved 3");
        assert_eq!(item.quantity_reserved, 3);
        assert_eq!(item.available_quantity(), 2);
        // Low stock threshold reached (2 <= 2)
        assert_eq!(item.take_domain_events().len(), 1);

        assert!(item.reserve(3, "ORD-2", now).is_err());

        item.commit_dispatch(2, "SHP-1", now);
        assert_eq!(item.quantity_on_hand, 3);
        assert_eq!(item.quantity_reserved, 1);

        item.release_reservation(1, "ORD-1", now);
        assert_eq!(item.quantity_reserved, 0);
        assert_eq!(item.available_quantity(), 3);
    }

    #[test]
    fn stock_item_adjust_restock_discontinue_and_reservation_cover_all_branches() {
        let now = Utc::now();
        for mt in [
            StockMovementType::InitialStock,
            StockMovementType::Restock,
            StockMovementType::Adjustment,
            StockMovementType::Reserved,
            StockMovementType::Released,
            StockMovementType::Dispatched,
        ] {
            assert!(!mt.as_str().is_empty());
        }
        for (st, raw) in [
            (ReservationStatus::Reserved, "Reserved"),
            (ReservationStatus::Committed, "Committed"),
            (ReservationStatus::Released, "Released"),
            (ReservationStatus::Rejected, "Rejected"),
        ] {
            assert_eq!(st.as_str(), raw);
            assert_eq!(ReservationStatus::parse(raw), st);
        }

        let product_id = Uuid::now_v7();
        let (mut item, no_mov) = StockItem::provision(product_id, "sku-zero", "Zero", 0, 2, now);
        assert!(no_mov.is_none());
        assert!(item.reserve(0, "ORD-0", now).is_err());
        assert!(item.restock(0, "", now).is_err());

        let m_default = item.restock(10, "  ", now).expect("restock default ref");
        assert_eq!(m_default.reference, "Manual warehouse restock");
        let m_custom = item.restock(5, "PO-99", now).expect("restock custom ref");
        assert_eq!(m_custom.reference, "PO-99");
        assert_eq!(item.quantity_on_hand, 15);

        assert!(item.adjust(-20, None, "shrinkage", now).is_err());
        let adj_def = item
            .adjust(-13, Some(3), "  ", now)
            .expect("adjust default");
        assert_eq!(adj_def.reference, "Inventory cycle count adjustment");
        assert_eq!(item.reorder_threshold, 3);
        assert_eq!(item.take_domain_events().len(), 1);

        let adj_custom = item
            .adjust(5, None, "found box", now)
            .expect("adjust custom");
        assert_eq!(adj_custom.reference, "found box");

        // Stock past i32 is refused as a conflict, and leaves the item as it was.
        let on_hand = item.quantity_on_hand;
        let overflow = item.restock(i32::MAX, "PO-MAX", now).unwrap_err();
        assert_eq!(overflow.code, "Inventory.StockCapacityExceeded");
        assert_eq!(overflow.error_type, ErrorType::Conflict);
        let overflow = item.adjust(i32::MAX, None, "miscount", now).unwrap_err();
        assert_eq!(overflow.code, "Inventory.StockCapacityExceeded");
        assert_eq!(item.quantity_on_hand, on_hand);

        item.mark_discontinued(now);
        assert!(item.restock(1, "blocked", now).is_err());

        let rehydrated = StockItem::rehydrate(
            item.id,
            item.product_id,
            item.sku.clone(),
            item.product_name.clone(),
            5,
            1,
            2,
            false,
            now,
        );
        assert_eq!(rehydrated.available_quantity(), 4);

        let mut res = StockReservation::create_reserved(
            Uuid::now_v7(),
            None,
            "ORD-100".into(),
            "Buyer".into(),
            "Street".into(),
            "City".into(),
            "US".into(),
            "10001".into(),
            vec![ReservedLineSnapshot {
                product_id,
                sku: "SKU-ZERO".into(),
                product_name: "Zero".into(),
                quantity: 1,
            }],
            now,
        );
        assert_eq!(res.take_domain_events().len(), 1);
        assert!(res.mark_released(now));
        assert!(!res.mark_released(now));
        // A shipment that left before the cancellation landed still commits the released hold.
        assert!(res.mark_committed(now));
        assert!(!res.mark_committed(now));

        let mut res2 = StockReservation::rehydrate(
            Uuid::now_v7(),
            Uuid::now_v7(),
            "ORD-101".into(),
            "Buyer".into(),
            "Street".into(),
            "City".into(),
            "US".into(),
            "10001".into(),
            ReservationStatus::Reserved,
            None,
            now,
            now,
            vec![],
        );
        assert!(res2.mark_committed(now));
        assert!(!res2.mark_committed(now));

        let mut rejected = StockReservation::create_rejected(
            Uuid::now_v7(),
            "ORD-102".into(),
            "Buyer".into(),
            "Out".into(),
            now,
        );
        assert_eq!(rejected.status, ReservationStatus::Rejected);
        assert_eq!(rejected.take_domain_events().len(), 1);

        let _ = InventoryErrors::stock_item_not_found(product_id);
    }
}
