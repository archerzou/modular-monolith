from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor, Query, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.web import format_utc, problem_response, require_permission, to_money
from modular_monolith.modules.orders.domain import OrderErrors
from modular_monolith.modules.orders.features.permissions import ORDERS_MANAGE, ORDERS_READ


@dataclass(frozen=True)
class GetOrderByIdQuery:
    order_id: UUID


@dataclass(frozen=True)
class OrderItemResponse:
    id: UUID
    product_id: UUID
    sku: str
    product_name: str
    quantity: int
    unit_price: Decimal
    line_total: Decimal


@dataclass(frozen=True)
class OrderResponse:
    id: UUID
    order_number: str
    customer_id: UUID
    customer_name: str
    customer_email: str
    shipping_street: str
    shipping_city: str
    shipping_country: str
    shipping_postal_code: str
    currency: str
    total_amount: Decimal
    status: str
    carrier: str | None
    tracking_code: str | None
    rejection_reason: str | None
    cancellation_reason: str | None
    created_at_utc: datetime
    updated_at_utc: datetime
    items: list[OrderItemResponse]


def map_order_head(h: dict[str, object], items: list[OrderItemResponse]) -> OrderResponse:
    return OrderResponse(
        id=h["id"],  # type: ignore[arg-type]
        order_number=str(h["order_number"]),
        customer_id=h["customer_id"],  # type: ignore[arg-type]
        customer_name=str(h["customer_name"]),
        customer_email=str(h["customer_email"]),
        shipping_street=str(h["shipping_street"]),
        shipping_city=str(h["shipping_city"]),
        shipping_country=str(h["shipping_country"]),
        shipping_postal_code=str(h["shipping_postal_code"]),
        currency=str(h["currency"]),
        total_amount=Decimal(str(h["total_amount"])),
        status=str(h["status"]),
        carrier=str(h["carrier"]) if h["carrier"] is not None else None,
        tracking_code=str(h["tracking_code"]) if h["tracking_code"] is not None else None,
        rejection_reason=str(h["rejection_reason"]) if h["rejection_reason"] is not None else None,
        cancellation_reason=str(h["cancellation_reason"]) if h["cancellation_reason"] is not None else None,
        created_at_utc=h["created_at_utc"],  # type: ignore[arg-type]
        updated_at_utc=h["updated_at_utc"],  # type: ignore[arg-type]
        items=items,
    )


class GetOrderByIdQueryHandler:
    _HEAD_SQL = """
        SELECT
            o.id,
            o.order_number,
            o.customer_id,
            o.customer_name,
            o.customer_email,
            o.shipping_street,
            o.shipping_city,
            o.shipping_country,
            o.shipping_postal_code,
            o.currency,
            o.total_amount,
            o.status,
            o.carrier,
            o.tracking_code,
            o.rejection_reason,
            o.cancellation_reason,
            o.created_at_utc,
            o.updated_at_utc
        FROM orders.orders o
    """
    _ITEMS_SQL = """
        SELECT
            oi.id,
            oi.product_id,
            oi.sku,
            oi.product_name,
            oi.quantity,
            oi.unit_price,
            oi.line_total
        FROM orders.order_items oi
        WHERE oi.order_id = %s
        ORDER BY oi.sku ASC
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, order_id: UUID, customer_id: UUID | None = None) -> Result[OrderResponse]:
        filters: list[Query] = [("o.id = %s", (order_id,))]
        if customer_id is not None:
            filters.append(("o.customer_id = %s", (customer_id,)))
        where, head_params = where_clause(filters)
        head_rows, item_rows = await self._db.fetch_batch(
            (self._HEAD_SQL + where, head_params), (self._ITEMS_SQL, (order_id,))
        )
        if not head_rows:
            return Result.failure(OrderErrors.not_found(order_id))
        head = head_rows[0]
        items = [
            OrderItemResponse(
                id=r["id"],
                product_id=r["product_id"],
                sku=str(r["sku"]),
                product_name=str(r["product_name"]),
                quantity=int(r["quantity"]),
                unit_price=Decimal(str(r["unit_price"])),
                line_total=Decimal(str(r["line_total"])),
            )
            for r in item_rows
        ]
        return Result.success(map_order_head(head, items))


def register_get_order_by_id_endpoint(
    router: APIRouter, handler: Callable[[UUID, UUID | None], Awaitable[Result[OrderResponse]]]
) -> None:
    @router.get("/api/orders/{order_id}")
    async def get_order_by_id(
        order_id: UUID,
        auth: AuthContext = Depends(require_permission(ORDERS_READ)),
    ) -> Response:
        customer_id = None if ORDERS_MANAGE in auth.permissions else auth.user_id
        res = await handler(order_id, customer_id)
        if res.is_failure:
            return problem_response(res.error)
        return JSONResponse(status_code=200, content=serialize_order(res.value))


def serialize_order(o: OrderResponse) -> dict[str, Any]:
    return {
        "id": str(o.id),
        "orderNumber": o.order_number,
        "customerId": str(o.customer_id),
        "customerName": o.customer_name,
        "customerEmail": o.customer_email,
        "shippingStreet": o.shipping_street,
        "shippingCity": o.shipping_city,
        "shippingCountry": o.shipping_country,
        "shippingPostalCode": o.shipping_postal_code,
        "currency": o.currency,
        "totalAmount": to_money(o.total_amount),
        "status": o.status,
        "carrier": o.carrier,
        "trackingCode": o.tracking_code,
        "rejectionReason": o.rejection_reason,
        "cancellationReason": o.cancellation_reason,
        "createdAtUtc": format_utc(o.created_at_utc),
        "updatedAtUtc": format_utc(o.updated_at_utc),
        "items": [
            {
                "id": str(i.id),
                "productId": str(i.product_id),
                "sku": i.sku,
                "productName": i.product_name,
                "quantity": i.quantity,
                "unitPrice": to_money(i.unit_price),
                "lineTotal": to_money(i.line_total),
            }
            for i in o.items
        ],
    }
