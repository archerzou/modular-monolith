from __future__ import annotations

from enum import StrEnum


class StockMovementType(StrEnum):
    INITIAL_STOCK = "InitialStock"
    RESTOCK = "Restock"
    ADJUSTMENT = "Adjustment"
    RESERVED = "Reserved"
    RELEASED = "Released"
    DISPATCHED = "Dispatched"
