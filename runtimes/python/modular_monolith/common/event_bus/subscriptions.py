from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from modular_monolith.common.event_bus.events import E, IntegrationEvent, build_topic_name
from modular_monolith.common.serialization import decode

HandlerCallable = Callable[[Any], Awaitable[None]]


class Subscription:
    """One named consumer of one topic. Every transport delivers each event once per subscription."""

    def __init__(
        self,
        event_type: type[IntegrationEvent],
        name: str,
        handler_type_name: str,
        handler: HandlerCallable,
    ) -> None:
        self.event_type = event_type
        self.topic_name = build_topic_name(event_type)
        self.name = name
        self.handler_type_name = handler_type_name
        self.handler = handler
        self.delivered = 0
        self.retried = 0
        self.dead_lettered = 0

    def decode(self, data: dict[str, Any]) -> IntegrationEvent:
        return decode(self.event_type, data)


class Subscriptions:
    """Collects subscriptions while modules register, then freezes into an O(1) topic routing table."""

    def __init__(self) -> None:
        self._registered: list[Subscription] = []
        self._by_topic: dict[str, tuple[Subscription, ...]] | None = None

    def subscribe(
        self,
        event_type: type[E],
        name: str,
        handler_type_name: str,
        handler: Callable[[E], Awaitable[None]],
    ) -> None:
        clean = name.strip()
        if not clean:
            raise ValueError("Subscription name is required.")
        if self._by_topic is not None:
            raise RuntimeError(f"Cannot add subscription '{clean}' after the event bus started.")
        if any(s.name.lower() == clean.lower() for s in self._registered):
            raise ValueError(f"Subscription '{clean}' is registered twice.")
        self._registered.append(Subscription(event_type, clean, handler_type_name, handler))

    def all(self) -> tuple[Subscription, ...]:
        """Freezes the table and returns every subscription, sorted by topic then name."""
        self._freeze()
        return tuple(self._registered)

    def for_topic(self, topic_name: str) -> tuple[Subscription, ...]:
        self._freeze()
        assert self._by_topic is not None
        return self._by_topic.get(topic_name, ())

    def _freeze(self) -> None:
        if self._by_topic is not None:
            return
        self._registered.sort(key=lambda s: (s.topic_name, s.name))
        routes: dict[str, list[Subscription]] = {}
        for sub in self._registered:
            routes.setdefault(sub.topic_name, []).append(sub)
        self._by_topic = {topic: tuple(subs) for topic, subs in routes.items()}
