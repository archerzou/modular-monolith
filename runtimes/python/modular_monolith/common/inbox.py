"""Idempotent integration event consumers.

Claim-first: the handler's transaction first inserts the consumer receipt into
`<schema>.inbox_message_consumers` with ON CONFLICT DO NOTHING. Zero rows means another delivery already
handled (or is handling) the event, so it is skipped. The primary key is the lock: a concurrent duplicate
blocks on the insert until the first transaction commits (then skips) or rolls back (then runs)."""

from __future__ import annotations

import json
from collections.abc import Awaitable, Callable

from modular_monolith.common.database import ModuleDatabase, qualified_table
from modular_monolith.common.domain import utc_now
from modular_monolith.common.event_bus.events import E, build_topic_name
from modular_monolith.common.event_bus.subscriptions import Subscriptions
from modular_monolith.common.serialization import encode


def idempotent(
    db: ModuleDatabase,
    consumer_name: str,
    handler: Callable[[E], Awaitable[None]],
) -> Callable[[E], Awaitable[None]]:
    consumers = qualified_table(db.schema_name, "inbox_message_consumers")
    messages = qualified_table(db.schema_name, "inbox_messages")

    async def _handle(event: E) -> None:
        async with db.transaction_scope() as scope:
            async with scope.conn.cursor() as cur:
                await cur.execute(
                    f"INSERT INTO {consumers} (inbox_message_id, name) VALUES (%s, %s) ON CONFLICT DO NOTHING",
                    (event.id, consumer_name),
                )
                if cur.rowcount == 0:
                    return
                await cur.execute(
                    f"INSERT INTO {messages} (id, type, content, occurred_on_utc, processed_on_utc) "
                    "VALUES (%s, %s, %s::jsonb, %s, %s) ON CONFLICT (id) DO NOTHING",
                    (
                        event.id,
                        build_topic_name(type(event)),
                        json.dumps(encode(event)),
                        event.occurred_on_utc,
                        utc_now(),
                    ),
                )
            await handler(event)
            await db.save_changes()

    return _handle


def subscribe_idempotent(
    subscriptions: Subscriptions,
    db: ModuleDatabase,
    event_type: type[E],
    name: str,
    handler_type_name: str,
    handler: Callable[[E], Awaitable[None]],
) -> None:
    """Subscribes `handler` under `name`; the subscription name doubles as the consumer receipt."""
    subscriptions.subscribe(event_type, name, handler_type_name, idempotent(db, name, handler))
