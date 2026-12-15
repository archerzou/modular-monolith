from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Error, Result


@dataclass
class PurchaseOrder:
    id: UUID
    product_id: UUID
    supplier: str
    ordered_quantity: int
    received_quantity: int
    status: str
    created_at_utc: datetime
    updated_at_utc: datetime

    def receive(self, quantity: int, now: datetime) -> Result[None]:
        if self.status not in ("Open", "PartiallyReceived"):
            return Result.failure(Error.conflict("Inventory.PurchaseOrderClosed", "The purchase order is closed."))
        if not 0 < quantity <= self.ordered_quantity - self.received_quantity:
            return Result.failure(Error.conflict("Inventory.OverReceipt", "Quantity exceeds the outstanding balance."))
        self.received_quantity += quantity
        self.status = "Received" if self.received_quantity == self.ordered_quantity else "PartiallyReceived"
        self.updated_at_utc = now
        return Result.success()

    def cancel(self, now: datetime) -> Result[None]:
        if self.status == "Received":
            return Result.failure(Error.conflict("Inventory.PurchaseOrderClosed", "All ordered units were received."))
        if self.status != "Cancelled":
            self.status = "Cancelled"
            self.updated_at_utc = now
        return Result.success()


NOT_FOUND = Error.not_found("Inventory.PurchaseOrderNotFound", "Purchase order was not found.")
DISCONTINUED = Error.conflict("Inventory.ProductDiscontinued", "This product is discontinued.")
REFERENCE_CONFLICT = Error.conflict("Inventory.ReceiptConflict", "This receipt reference has a different quantity.")
STOCK_LIMIT = Error.conflict("Inventory.StockCapacityExceeded", "Receipt would exceed stock capacity.")
