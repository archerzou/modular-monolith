from __future__ import annotations

from collections.abc import Callable
from typing import Any
from uuid import UUID

from modular_monolith.common.database import ModuleDatabase
from modular_monolith.common.domain import Result
from modular_monolith.modules.shipments.database.schema import SHIPMENTS_SCHEMA
from modular_monolith.modules.shipments.domain import Shipment, ShipmentErrors, ShipmentStatus


class ShipmentsDb(ModuleDatabase):
    """The shipments module database: its unit of work plus every query and write against the `shipments` schema."""

    def __init__(self, pool: Any) -> None:
        super().__init__(pool, "Shipments", SHIPMENTS_SCHEMA, "ShipmentsDbContext")

    _SHIPMENT_SELECT_BY_ID = """
        SELECT id, shipment_number, order_id, order_number, recipient_name,
               shipping_street, shipping_city, shipping_country, shipping_postal_code,
               status, carrier, tracking_code, created_at_utc, updated_at_utc,
               dispatched_at_utc, delivered_at_utc
        FROM shipments.shipments
        WHERE id = %s
    """

    _SHIPMENT_SELECT_BY_ORDER_ID = """
        SELECT id, shipment_number, order_id, order_number, recipient_name,
               shipping_street, shipping_city, shipping_country, shipping_postal_code,
               status, carrier, tracking_code, created_at_utc, updated_at_utc,
               dispatched_at_utc, delivered_at_utc
        FROM shipments.shipments
        WHERE order_id = %s
        FOR UPDATE
    """

    _SHIPMENT_INSERT_HEAD = """
        INSERT INTO shipments.shipments (
            id, shipment_number, order_id, order_number, recipient_name,
            shipping_street, shipping_city, shipping_country, shipping_postal_code,
            status, carrier, tracking_code, created_at_utc, updated_at_utc,
            dispatched_at_utc, delivered_at_utc, customer_id
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
    """

    _SHIPMENT_INSERT_ITEM = """
        INSERT INTO shipments.shipment_items (
            id, shipment_id, product_id, sku, product_name, quantity
        )
        VALUES (%s, %s, %s, %s, %s, %s)
    """

    _SHIPMENT_UPDATE_HEAD = """
        UPDATE shipments.shipments
        SET status = %s,
            carrier = %s,
            tracking_code = %s,
            updated_at_utc = %s,
            dispatched_at_utc = %s,
            delivered_at_utc = %s
        WHERE id = %s
    """

    _SHIPMENT_UPDATE_HEAD_IF_STATUS = """
        UPDATE shipments.shipments
        SET status = %s,
            carrier = %s,
            tracking_code = %s,
            updated_at_utc = %s,
            dispatched_at_utc = %s,
            delivered_at_utc = %s
        WHERE id = %s AND status = %s
    """

    @staticmethod
    def _map(head: dict[str, Any]) -> Shipment:
        """The shipment without its lines: no status change reads them."""
        return Shipment(
            shipment_id=head["id"],
            shipment_number=head["shipment_number"],
            order_id=head["order_id"],
            order_number=head["order_number"],
            recipient_name=head["recipient_name"],
            shipping_street=head["shipping_street"],
            shipping_city=head["shipping_city"],
            shipping_country=head["shipping_country"],
            shipping_postal_code=head["shipping_postal_code"],
            status=ShipmentStatus(head["status"]),
            carrier=head["carrier"],
            tracking_code=head["tracking_code"],
            created_at_utc=head["created_at_utc"],
            updated_at_utc=head["updated_at_utc"],
            dispatched_at_utc=head["dispatched_at_utc"],
            delivered_at_utc=head["delivered_at_utc"],
            items=[],
        )

    async def lock_order(self, order_id: UUID) -> None:
        async with self.require_scope().conn.cursor() as cur:
            await cur.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s::uuid::text, 0))", (order_id,))

    async def is_order_cancelled(self, order_id: UUID) -> bool:
        async with self.require_scope().conn.cursor() as cur:
            await cur.execute("SELECT 1 FROM shipments.cancelled_orders WHERE order_id = %s", (order_id,))
            return await cur.fetchone() is not None

    async def record_cancellation(self, order_id: UUID) -> None:
        async with self.require_scope().conn.cursor() as cur:
            await cur.execute(
                "INSERT INTO shipments.cancelled_orders (order_id) VALUES (%s) ON CONFLICT DO NOTHING", (order_id,)
            )

    async def change(self, shipment_id: UUID, transition: Callable[[Shipment], Result[None]]) -> Result[None]:
        """Reads the shipment without a lock, applies `transition`, and writes it back only if no other
        request moved its status in the meantime (a compare-and-set on `status`). The losing request gets
        `Shipments.ChangedConcurrently` (409) instead of overwriting the winner, and a transition the domain
        refuses opens no transaction."""
        async with self.read_connection() as conn, conn.cursor() as cur:
            await cur.execute(self._SHIPMENT_SELECT_BY_ID, (shipment_id,))
            head = await cur.fetchone()
        if head is None:
            return Result.failure(ShipmentErrors.not_found(shipment_id))

        shipment = self._map(head)
        read_status = shipment.status
        res = transition(shipment)
        if res.is_failure:
            return res

        async with self.transaction_scope() as scope:
            scope.track(shipment)
            async with scope.conn.cursor() as cur:
                await cur.execute(
                    self._SHIPMENT_UPDATE_HEAD_IF_STATUS,
                    (*self._update_params(shipment), str(read_status)),
                )
                if cur.rowcount == 0:
                    return Result.failure(ShipmentErrors.changed_concurrently(shipment_id))
            await self.save_changes()
        return Result.success()

    async def get_shipment_by_order_id(self, order_id: UUID) -> Shipment | None:
        """The order's shipment under a row lock, so the inbox handler that reads it and a warehouse
        status change cannot overwrite each other."""
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._SHIPMENT_SELECT_BY_ORDER_ID, (order_id,))
            head = await cur.fetchone()
        if head is None:
            return None
        shipment = self._map(head)
        scope.track(shipment)
        return shipment

    def insert_shipment(self, shipment: Shipment, customer_id: UUID | None = None) -> None:
        scope = self.require_scope()
        scope.track(shipment)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._SHIPMENT_INSERT_HEAD,
                    (
                        shipment.id,
                        shipment.shipment_number,
                        shipment.order_id,
                        shipment.order_number,
                        shipment.recipient_name,
                        shipment.shipping_street,
                        shipment.shipping_city,
                        shipment.shipping_country,
                        shipment.shipping_postal_code,
                        str(shipment.status),
                        shipment.carrier,
                        shipment.tracking_code,
                        shipment.created_at_utc,
                        shipment.updated_at_utc,
                        shipment.dispatched_at_utc,
                        shipment.delivered_at_utc,
                        customer_id,
                    ),
                )
                for item in shipment.items:
                    await cur.execute(
                        self._SHIPMENT_INSERT_ITEM,
                        (
                            item.id,
                            item.shipment_id,
                            item.product_id,
                            item.sku,
                            item.product_name,
                            item.quantity,
                        ),
                    )

        scope.stage(_op)

    def update_shipment(self, shipment: Shipment) -> None:
        scope = self.require_scope()
        scope.track(shipment)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(self._SHIPMENT_UPDATE_HEAD, self._update_params(shipment))

        scope.stage(_op)

    @staticmethod
    def _update_params(shipment: Shipment) -> tuple[Any, ...]:
        return (
            str(shipment.status),
            shipment.carrier,
            shipment.tracking_code,
            shipment.updated_at_utc,
            shipment.dispatched_at_utc,
            shipment.delivered_at_utc,
            shipment.id,
        )
