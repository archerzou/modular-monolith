from __future__ import annotations

from dataclasses import dataclass
from uuid import UUID

from modular_monolith.common.event_bus.events import IntegrationEvent


@dataclass(frozen=True)
class UserProfileUpdatedIntegrationEvent(IntegrationEvent):
    user_id: UUID
    email: str
    first_name: str
    last_name: str
