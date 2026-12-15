from __future__ import annotations

from enum import StrEnum


class ReservationStatus(StrEnum):
    RESERVED = "Reserved"
    COMMITTED = "Committed"
    RELEASED = "Released"
    REJECTED = "Rejected"
