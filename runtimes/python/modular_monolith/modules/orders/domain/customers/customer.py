from __future__ import annotations

from datetime import datetime
from uuid import UUID

from modular_monolith.common.domain import Entity


class Customer(Entity):
    def __init__(
        self,
        customer_id: UUID,
        email: str,
        first_name: str,
        last_name: str,
        created_at_utc: datetime,
    ) -> None:
        super().__init__()
        self.id = customer_id
        self.email = email
        self.first_name = first_name
        self.last_name = last_name
        self.created_at_utc = created_at_utc

    @property
    def full_name(self) -> str:
        return f"{self.first_name} {self.last_name}".strip()

    @staticmethod
    def create(
        customer_id: UUID,
        email: str,
        first_name: str,
        last_name: str,
        created_at_utc: datetime,
    ) -> Customer:
        return Customer(
            customer_id=customer_id,
            email=email.strip().lower(),
            first_name=first_name.strip(),
            last_name=last_name.strip(),
            created_at_utc=created_at_utc,
        )
