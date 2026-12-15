from __future__ import annotations

from modular_monolith.modules.inventory.contracts.low_stock_detected_integration_event import (
    LowStockDetectedIntegrationEvent,
)
from modular_monolith.modules.inventory.contracts.order_stock_rejected_integration_event import (
    OrderStockRejectedIntegrationEvent,
)
from modular_monolith.modules.inventory.contracts.order_stock_reserved_integration_event import (
    OrderStockReservedIntegrationEvent,
)
from modular_monolith.modules.inventory.contracts.reserved_order_line_contract import ReservedOrderLineContract

__all__ = [
    "LowStockDetectedIntegrationEvent",
    "OrderStockRejectedIntegrationEvent",
    "OrderStockReservedIntegrationEvent",
    "ReservedOrderLineContract",
]
