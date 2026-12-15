from __future__ import annotations

from enum import StrEnum


class ProductStatus(StrEnum):
    DRAFT = "Draft"
    ACTIVE = "Active"
    DISCONTINUED = "Discontinued"
