from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from uuid import UUID

from fastapi import APIRouter, Depends, Header, Response
from fastapi.responses import JSONResponse
from pydantic import ConfigDict, StrictInt, StrictStr

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.domain import Result
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock, Validator
from modular_monolith.common.web import EMPTY_UUID, RequestModel, problem_response, require_permission
from modular_monolith.modules.catalog.contracts import CatalogPublicApi
from modular_monolith.modules.orders.contracts import OrderLineItemContract, OrderPlacedIntegrationEvent
from modular_monolith.modules.orders.database.orders_db import OrdersDb, is_idempotency_key_conflict
from modular_monolith.modules.orders.domain import (
    Customer,
    Order,
    OrderErrors,
    OrderLineSnapshot,
    OrderPlacedDomainEvent,
)
from modular_monolith.modules.orders.features.permissions import ORDERS_CREATE

MAX_ORDER_LINES = 100
"""The most lines one order may have. Every line costs work in the saga, and a stock rejection lists each one."""


@dataclass(frozen=True)
class PlaceOrderLineRequest:
    product_id: UUID
    quantity: int


@dataclass(frozen=True)
class PlaceOrderCommand:
    customer_id: UUID
    fallback_email: str | None
    recipient_name: str | None
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    items: tuple[PlaceOrderLineRequest, ...]
    idempotency_key: str | None = None


class PlaceOrderCommandHandler:
    def __init__(self, catalog_api: CatalogPublicApi, clock: Clock, db: OrdersDb) -> None:
        self._catalog_api = catalog_api
        self._clock = clock
        self._db = db

    async def handle(self, command: PlaceOrderCommand) -> Result[UUID]:
        v = (
            Validator()
            .not_empty_uuid("CustomerId", command.customer_id)
            .max_length("RecipientName", (command.recipient_name or "").strip(), 200)
            .not_empty("ShippingStreet", command.shipping_street)
            .max_length("ShippingStreet", command.shipping_street, 250)
            .not_empty("ShippingCity", command.shipping_city)
            .max_length("ShippingCity", command.shipping_city, 100)
            .not_empty("ShippingCountry", command.shipping_country)
            .max_length("ShippingCountry", command.shipping_country, 100)
            .not_empty("ShippingPostalCode", command.shipping_postal_code)
            .max_length("ShippingPostalCode", command.shipping_postal_code, 30)
            .not_empty_collection("Items", command.items)
            .max_items("Items", command.items, MAX_ORDER_LINES)
            .max_length("IdempotencyKey", (command.idempotency_key or "").strip(), 100)
        )
        for idx, line in enumerate(command.items):
            v.not_empty_uuid(f"Items[{idx}].ProductId", line.product_id)
            v.greater_than(f"Items[{idx}].Quantity", line.quantity, 0)
            v.less_than_or_equal(f"Items[{idx}].Quantity", line.quantity, 10_000)

        err = v.build_error()
        if err is not None:
            return Result.failure(err)

        # A retried request with the same key gets the order the first attempt placed.
        key = command.idempotency_key.strip() if command.idempotency_key and command.idempotency_key.strip() else None
        if key is not None:
            existing = await self._db.find_order_id_by_idempotency_key(command.customer_id, key)
            if existing is not None:
                return Result.success(existing)

        try:
            async with self._db.transaction_scope():
                return await self._place(command, key)
        except Exception as exc:
            if key is None or not is_idempotency_key_conflict(exc):
                raise
            # A concurrent retry with the same key placed the order first.
            existing = await self._db.find_order_id_by_idempotency_key(command.customer_id, key)
            if existing is None:
                raise
            return Result.success(existing)

    async def _place(self, command: PlaceOrderCommand, idempotency_key: str | None) -> Result[UUID]:
        now = self._clock()
        customer = await self._db.get_customer(command.customer_id)
        if customer is None:
            if not command.fallback_email or not command.fallback_email.strip():
                return Result.failure(OrderErrors.customer_not_found(command.customer_id))
            fallback_name = (
                command.recipient_name.strip()
                if command.recipient_name and command.recipient_name.strip()
                else command.fallback_email.split("@")[0]
            )
            customer = Customer.create(
                customer_id=command.customer_id,
                email=command.fallback_email,
                first_name=fallback_name,
                last_name="",
                created_at_utc=now,
            )
            self._db.insert_fallback_customer(customer)

        # Consolidate duplicate product lines while preserving insertion order
        consolidated: dict[UUID, int] = {}
        for line in command.items:
            consolidated[line.product_id] = consolidated.get(line.product_id, 0) + line.quantity

        products = await self._catalog_api.get_active_products_by_ids(list(consolidated.keys()))
        snapshots: list[OrderLineSnapshot] = []
        order_currency: str | None = None

        for prod_id, qty in consolidated.items():
            snap = products.get(prod_id)
            if snap is None:
                return Result.failure(OrderErrors.product_unavailable(prod_id))
            if order_currency is None:
                order_currency = snap.currency
            elif order_currency.upper() != snap.currency.upper():
                return Result.failure(OrderErrors.MIXED_CURRENCIES)
            snapshots.append(
                OrderLineSnapshot(
                    product_id=snap.product_id,
                    sku=snap.sku,
                    product_name=snap.name,
                    quantity=qty,
                    unit_price=snap.unit_price,
                )
            )

        created = Order.create(
            customer_id=customer.id,
            customer_name=customer.full_name,
            customer_email=customer.email,
            shipping_street=command.shipping_street,
            shipping_city=command.shipping_city,
            shipping_country=command.shipping_country,
            shipping_postal_code=command.shipping_postal_code,
            currency=order_currency or "USD",
            line_snapshots=snapshots,
            utc_now=now,
            recipient_name=command.recipient_name,
            idempotency_key=idempotency_key,
        )
        if created.is_failure:
            return Result.failure(created.error)

        self._db.insert_order(created.value)
        await self._db.save_changes()
        return Result.success(created.value.id)


class OrderPlacedDomainEventHandler:
    def __init__(self, event_bus: EventBus) -> None:
        self._event_bus = event_bus

    async def handle(self, ev: OrderPlacedDomainEvent) -> None:
        items = tuple(
            OrderLineItemContract(i.product_id, i.sku, i.product_name, i.quantity, i.unit_price) for i in ev.items
        )
        await self._event_bus.publish(
            OrderPlacedIntegrationEvent(
                id=ev.id,
                occurred_on_utc=ev.occurred_on_utc,
                order_id=ev.order_id,
                order_number=ev.order_number,
                customer_id=ev.customer_id,
                customer_name=ev.customer_name,
                customer_email=ev.customer_email,
                shipping_street=ev.shipping_street,
                shipping_city=ev.shipping_city,
                shipping_country=ev.shipping_country,
                shipping_postal_code=ev.shipping_postal_code,
                items=items,
            )
        )


class OrderLineItemInput(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    productId: UUID = EMPTY_UUID
    quantity: StrictInt = 0


class PlaceOrderRequest(RequestModel):
    model_config = ConfigDict(populate_by_name=True)
    recipientName: StrictStr | None = None
    shippingStreet: str = ""
    shippingCity: str = ""
    shippingCountry: str = ""
    shippingPostalCode: str = ""
    items: list[OrderLineItemInput] = []


def register_place_order_endpoint(
    router: APIRouter, handler: Callable[[PlaceOrderCommand], Awaitable[Result[UUID]]]
) -> None:
    @router.post("/api/orders", status_code=201)
    async def place_order(
        body: PlaceOrderRequest,
        auth: AuthContext = Depends(require_permission(ORDERS_CREATE)),
        idempotency_key: str | None = Header(default=None, alias="Idempotency-Key"),
    ) -> Response:
        lines = tuple(PlaceOrderLineRequest(product_id=i.productId, quantity=i.quantity) for i in body.items)
        res = await handler(
            PlaceOrderCommand(
                customer_id=auth.user_id,
                fallback_email=auth.email,
                recipient_name=body.recipientName,
                shipping_street=body.shippingStreet,
                shipping_city=body.shippingCity,
                shipping_country=body.shippingCountry,
                shipping_postal_code=body.shippingPostalCode,
                items=lines,
                idempotency_key=idempotency_key,
            )
        )
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(
            status_code=201,
            content={"orderId": str(res.value)},
            headers={"Location": f"/api/orders/{res.value}"},
        )
