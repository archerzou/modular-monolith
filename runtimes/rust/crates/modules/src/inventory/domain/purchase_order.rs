use chrono::{DateTime, Utc};
use modular_monolith_common::domain::{AppError, AppResult};
use modular_monolith_common::kernel::Validator;
use uuid::Uuid;

#[derive(Debug)]
pub struct PurchaseOrder {
    pub id: Uuid,
    pub product_id: Uuid,
    pub supplier: String,
    pub ordered_quantity: i32,
    pub received_quantity: i32,
    pub status: String,
    pub created_at_utc: DateTime<Utc>,
    pub updated_at_utc: DateTime<Utc>,
}

pub struct PurchaseReceipt {
    pub reference: String,
    pub quantity: i32,
}

/// The largest quantity one purchase order or receipt may carry.
pub const MAX_PURCHASE_QUANTITY: i32 = 1_000_000;

fn check_quantity(v: &mut Validator, quantity: i32) {
    v.check(
        (1..=MAX_PURCHASE_QUANTITY).contains(&quantity),
        "Quantity.OutOfRange",
        "'Quantity' must be between 1 and 1000000.",
    );
}

impl PurchaseReceipt {
    pub fn new(reference: &str, quantity: i32) -> AppResult<Self> {
        let reference = reference.trim();
        let mut v = Validator::new();
        check_quantity(&mut v, quantity);
        v.not_empty(reference, "ReceiptReference");
        v.max_len(reference, 100, "ReceiptReference");
        v.finish()?;
        Ok(Self {
            reference: reference.to_owned(),
            quantity,
        })
    }
}

impl PurchaseOrder {
    pub fn open(
        product_id: Uuid,
        supplier: &str,
        quantity: i32,
        now: DateTime<Utc>,
    ) -> AppResult<Self> {
        let supplier = supplier.trim();
        let mut v = Validator::new();
        v.not_nil_uuid(product_id, "ProductId");
        v.not_empty(supplier, "Supplier");
        v.max_len(supplier, 120, "Supplier");
        check_quantity(&mut v, quantity);
        v.finish()?;
        Ok(Self {
            id: Uuid::now_v7(),
            product_id,
            supplier: supplier.to_owned(),
            ordered_quantity: quantity,
            received_quantity: 0,
            status: "Open".into(),
            created_at_utc: now,
            updated_at_utc: now,
        })
    }

    pub fn receive(&mut self, receipt: &PurchaseReceipt, now: DateTime<Utc>) -> AppResult<()> {
        if !matches!(self.status.as_str(), "Open" | "PartiallyReceived") {
            return Err(Self::closed());
        }
        if receipt.quantity > self.ordered_quantity - self.received_quantity {
            return Err(AppError::conflict(
                "Inventory.OverReceipt",
                "Quantity exceeds the outstanding balance.",
            ));
        }
        self.received_quantity += receipt.quantity;
        self.status = if self.ordered_quantity == self.received_quantity {
            "Received"
        } else {
            "PartiallyReceived"
        }
        .into();
        self.updated_at_utc = now;
        Ok(())
    }

    pub fn cancel(&mut self, now: DateTime<Utc>) -> AppResult<()> {
        if self.status == "Received" {
            return Err(Self::closed());
        }
        if self.status != "Cancelled" {
            self.status = "Cancelled".into();
            self.updated_at_utc = now;
        }
        Ok(())
    }

    fn closed() -> AppError {
        AppError::conflict(
            "Inventory.PurchaseOrderClosed",
            "The purchase order is closed.",
        )
    }

    pub fn ensure_active_stock(discontinued: bool) -> AppResult<()> {
        if discontinued {
            return Err(AppError::conflict(
                "Inventory.ProductDiscontinued",
                "This product is discontinued.",
            ));
        }
        Ok(())
    }

    pub fn ensure_stock_capacity(on_hand: i32, quantity: i32) -> AppResult<()> {
        if on_hand.checked_add(quantity).is_none() {
            return Err(AppError::conflict(
                "Inventory.StockCapacityExceeded",
                "Receipt would exceed stock capacity.",
            ));
        }
        Ok(())
    }
}
