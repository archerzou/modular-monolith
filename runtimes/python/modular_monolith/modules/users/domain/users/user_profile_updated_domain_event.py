from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.domain import DomainEvent


@dataclass(frozen=True)
class UserProfileUpdatedDomainEvent(DomainEvent):
    user_id: UUID
    email: str
    first_name: str
    last_name: str
