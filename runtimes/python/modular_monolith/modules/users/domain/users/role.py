from __future__ import annotations

from dataclasses import dataclass
from typing import ClassVar


@dataclass(frozen=True)
class Role:
    name: str

    ADMIN: ClassVar[Role]
    CATALOG_MANAGER: ClassVar[Role]
    WAREHOUSE_OPERATOR: ClassVar[Role]
    CUSTOMER: ClassVar[Role]

    @staticmethod
    def from_name(name: str) -> Role | None:
        mapping = {
            "Admin": Role.ADMIN,
            "CatalogManager": Role.CATALOG_MANAGER,
            "WarehouseOperator": Role.WAREHOUSE_OPERATOR,
            "Customer": Role.CUSTOMER,
        }
        return mapping.get(name)


Role.ADMIN = Role("Admin")
Role.CATALOG_MANAGER = Role("CatalogManager")
Role.WAREHOUSE_OPERATOR = Role("WarehouseOperator")
Role.CUSTOMER = Role("Customer")
