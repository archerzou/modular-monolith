from __future__ import annotations

import dataclasses
from datetime import datetime
from typing import Protocol, TypeVar
from uuid import UUID


@dataclasses.dataclass(frozen=True)
class IntegrationEvent:
    id: UUID
    occurred_on_utc: datetime


E = TypeVar("E", bound=IntegrationEvent)


class EventBus(Protocol):
    """A transport for integration events: in-memory channels or RabbitMQ."""

    @property
    def transport_name(self) -> str: ...

    async def publish(self, integration_event: IntegrationEvent) -> None: ...

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def pending_count(self, subscription_name: str) -> int: ...


def build_topic_name(event_type: type[IntegrationEvent] | str) -> str:
    raw = event_type if isinstance(event_type, str) else event_type.__name__
    suffix = "IntegrationEvent"
    if raw.endswith(suffix) and len(raw) > len(suffix):
        raw = raw[: -len(suffix)]
    parts: list[str] = []
    for idx, ch in enumerate(raw):
        if idx > 0 and ch.isupper():
            parts.append("-")
        parts.append(ch.lower())
    return "".join(parts)
