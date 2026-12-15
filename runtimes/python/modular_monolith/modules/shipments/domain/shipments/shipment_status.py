from __future__ import annotations

from enum import StrEnum


class ShipmentStatus(StrEnum):
    PENDING = "Pending"
    PICKING = "Picking"
    PACKED = "Packed"
    DISPATCHED = "Dispatched"
    DELIVERED = "Delivered"
    CANCELLED = "Cancelled"
