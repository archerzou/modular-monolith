from __future__ import annotations

import asyncio
import json
import logging
import time
from dataclasses import dataclass
from typing import Any

from modular_monolith.common.database import ModuleDatabase, qualified_table
from modular_monolith.common.metrics import OUTBOX_DISPATCHED, OUTBOX_FAILED, metrics
from modular_monolith.common.serialization import decode
from modular_monolith.common.telemetry import trace_span

logger = logging.getLogger("modular_monolith.outbox")


@dataclass(frozen=True)
class OutboxOptions:
    max_attempts: int = 10
    retry_delay_seconds: int = 30
    retention_days: int = 7
    # Workers per module in this process, after the pool guard (`AppSettings.outbox_workers_per_module`).
    workers: int = 4


RETENTION_BATCH_SIZE = 1000
RETENTION_INTERVAL_SECONDS = 3600.0


def _purge_sql(messages: str, consumers: str, foreign_key: str) -> str:
    """Deletes one batch of expired processed messages and their consumer rows, returning the count."""
    return (
        f"WITH expired AS (DELETE FROM {messages} WHERE id IN ("
        f"SELECT id FROM {messages} WHERE processed_on_utc < now() - make_interval(days => %s) "
        f"ORDER BY processed_on_utc LIMIT {RETENTION_BATCH_SIZE}) RETURNING id), "
        f"consumers AS (DELETE FROM {consumers} WHERE {foreign_key} IN (SELECT id FROM expired)) "
        "SELECT COUNT(*)::int AS deleted FROM expired"
    )


class OutboxProcessor:
    """Dispatches a module's outbox rows to its domain event handlers with `workers` competing workers.
    Batches are claimed with FOR UPDATE SKIP LOCKED, so workers and instances can poll together; a failed
    row is retried with a delay until it reaches `max_attempts`, then stays parked with its error."""

    BATCH_SIZE = 25
    FALLBACK_POLL_SECONDS = 2.0

    def __init__(self, db: ModuleDatabase, options: OutboxOptions) -> None:
        self._db = db
        self._options = OutboxOptions(
            max(1, options.max_attempts),
            max(0, options.retry_delay_seconds),
            options.retention_days,
            max(1, options.workers),
        )
        self._messages = qualified_table(db.schema_name, "outbox_messages")
        self._consumers = qualified_table(db.schema_name, "outbox_message_consumers")
        self._purge_statements = (
            _purge_sql(self._messages, self._consumers, "outbox_message_id"),
            _purge_sql(
                qualified_table(db.schema_name, "inbox_messages"),
                qualified_table(db.schema_name, "inbox_message_consumers"),
                "inbox_message_id",
            ),
        )
        self._tasks: list[asyncio.Task[None]] = []
        self._busy = 0

    @property
    def is_busy(self) -> bool:
        return self._busy > 0

    async def start(self) -> None:
        if not self._tasks:
            self._tasks = [
                asyncio.create_task(self._loop(index), name=f"outbox-{self._db.schema_name}-{index}")
                for index in range(self._options.workers)
            ]

    async def stop(self) -> None:
        for task in self._tasks:
            task.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()

    async def process_pending(self) -> None:
        """Dispatches batches until one comes back short: a batch that was not full left nothing due, so
        claiming again would only cost an empty transaction on every wakeup."""
        while await self.process_batch() == self.BATCH_SIZE:
            pass

    async def process_batch(self) -> int:
        """Claims and dispatches one batch; returns how many messages it claimed."""
        self._busy += 1
        try:
            async with self._db.pool.connection() as conn, conn.transaction():
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"SELECT id, type, content, trace_parent, attempt_count FROM {self._messages} "
                        "WHERE processed_on_utc IS NULL AND attempt_count < %s "
                        "AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now()) "
                        "ORDER BY occurred_on_utc LIMIT %s FOR UPDATE SKIP LOCKED",
                        (self._options.max_attempts, self.BATCH_SIZE),
                    )
                    rows = await cur.fetchall()

                # A full batch means there is probably more: one more idle worker starts claiming while
                # this one dispatches, so the number of busy workers grows with the backlog.
                if len(rows) == self.BATCH_SIZE:
                    self._db.wakeup.wake_idle()

                for row in rows:
                    error: str | None = None
                    try:
                        await self._dispatch(conn, row)
                    except asyncio.CancelledError:
                        raise
                    except Exception as exc:
                        error = str(exc)[:1900]
                    async with conn.cursor() as cur:
                        if error is None:
                            metrics.add(OUTBOX_DISPATCHED, 1, {"context": self._db.db_context_name})
                            await cur.execute(
                                f"UPDATE {self._messages} SET processed_on_utc = now(), error = NULL, "
                                "next_attempt_on_utc = NULL WHERE id = %s",
                                (row["id"],),
                            )
                        else:
                            metrics.add(OUTBOX_FAILED, 1, {"context": self._db.db_context_name})
                            self._log_failure(row, error)
                            await cur.execute(
                                f"UPDATE {self._messages} SET attempt_count = attempt_count + 1, error = %s, "
                                "next_attempt_on_utc = now() + make_interval(secs => %s) WHERE id = %s",
                                (error, self._options.retry_delay_seconds, row["id"]),
                            )
                return len(rows)
        finally:
            self._busy -= 1

    async def purge_expired(self) -> int:
        """Deletes processed outbox messages and inbox records older than `retention_days`, in batches."""
        if self._options.retention_days <= 0:
            return 0
        purged = 0
        for sql in self._purge_statements:
            while True:
                async with self._db.pool.connection() as conn, conn.cursor() as cur:
                    await cur.execute(sql, (self._options.retention_days,))
                    row = await cur.fetchone()
                deleted = int(row["deleted"]) if row else 0
                purged += deleted
                if deleted < RETENTION_BATCH_SIZE:
                    break
        return purged

    async def _purge_if_due(self, next_purge: float) -> float:
        if time.monotonic() < next_purge:
            return next_purge
        try:
            purged = await self.purge_expired()
            if purged > 0:
                logger.info("Purged %d expired outbox and inbox messages for %s", purged, self._db.db_context_name)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            logger.warning("Purging expired messages failed for %s: %s", self._db.db_context_name, exc)
        return time.monotonic() + RETENTION_INTERVAL_SECONDS

    async def _dispatch(self, conn: Any, row: dict[str, Any]) -> None:
        with trace_span(
            f"outbox.dispatch {self._db.db_context_name}",
            kind=4,
            parent_traceparent=row["trace_parent"],
            attributes={
                "messaging.outbox.context": self._db.db_context_name,
                "messaging.message.id": str(row["id"]),
                "messaging.domain_event.type": row["type"],
            },
        ):
            route = self._db.route(row["type"])
            if route is None:
                raise RuntimeError(f"Unsupported outbox event type '{row['type']}'.")
            content = row["content"]
            event = decode(route.event_type, json.loads(content) if isinstance(content, str) else content)
            # Handlers are recorded as they succeed, so only a retried message can have any to skip.
            done: set[str] = set()
            if row["attempt_count"] > 0:
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"SELECT name FROM {self._consumers} WHERE outbox_message_id = %s", (row["id"],)
                    )
                    done = {r["name"] for r in await cur.fetchall()}
            for handler_name, handler in route.handlers:
                if handler_name in done:
                    continue
                await handler(event)
                async with conn.cursor() as cur:
                    await cur.execute(
                        f"INSERT INTO {self._consumers} (outbox_message_id, name) VALUES (%s, %s) "
                        "ON CONFLICT (outbox_message_id, name) DO NOTHING",
                        (row["id"], handler_name),
                    )

    def _log_failure(self, row: dict[str, Any], error: str) -> None:
        attempt = int(row["attempt_count"]) + 1
        if attempt >= self._options.max_attempts:
            logger.error(
                "Outbox message %s (%s) in %s exhausted %d attempts and stays parked: %s",
                row["id"],
                row["type"],
                self._db.db_context_name,
                attempt,
                error,
            )
        else:
            logger.warning(
                "Outbox message %s (%s) in %s failed attempt %d; retrying in %ds: %s",
                row["id"],
                row["type"],
                self._db.db_context_name,
                attempt,
                self._options.retry_delay_seconds,
                error,
            )

    async def _loop(self, index: int) -> None:
        # The first worker also claims at startup, purges, and polls on a timer for rows no pulse announces
        # (a retry that became due, rows a stopped instance left). The others run only when pulsed, so idle
        # workers add no database load.
        polls = index == 0
        next_purge = time.monotonic()
        while True:
            if not polls:
                await self._db.wakeup.wait()
            try:
                await self.process_pending()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning("Outbox cycle for %s failed: %s", self._db.db_context_name, exc)
            if polls:
                next_purge = await self._purge_if_due(next_purge)
                await self._db.wakeup.wait(self.FALLBACK_POLL_SECONDS)
