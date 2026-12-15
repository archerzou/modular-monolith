from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from decimal import Decimal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from fastapi.responses import JSONResponse

from modular_monolith.common.auth import AuthContext
from modular_monolith.common.database import PostgresQueryExecutor, where_clause
from modular_monolith.common.domain import Result
from modular_monolith.common.web import problem_response, require_permission, to_money
from modular_monolith.modules.orders.features.permissions import ORDERS_MANAGE, ORDERS_READ


@dataclass(frozen=True)
class GetOrdersOverviewQuery:
    pass


@dataclass(frozen=True)
class OrdersOverviewResponse:
    total_orders: int
    pending_stock_count: int
    confirmed_count: int
    shipped_count: int
    delivered_count: int
    rejected_or_cancelled_count: int
    confirmed_revenue: Decimal


class GetOrdersOverviewQueryHandler:
    _SQL = """
        SELECT
            COUNT(*)::int AS total_orders,
            COUNT(*) FILTER (WHERE status = 'PendingStock')::int AS pending_stock_count,
            COUNT(*) FILTER (WHERE status = 'Confirmed')::int AS confirmed_count,
            COUNT(*) FILTER (WHERE status = 'Shipped')::int AS shipped_count,
            COUNT(*) FILTER (WHERE status = 'Delivered')::int AS delivered_count,
            COUNT(*) FILTER (WHERE status IN ('StockRejected', 'Cancelled'))::int AS rejected_or_cancelled_count,
            COALESCE(
                SUM(total_amount) FILTER (WHERE status IN ('Confirmed', 'Shipped', 'Delivered')),
                0
            ) AS confirmed_revenue
        FROM orders.orders
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def handle(self, customer_id: UUID | None = None) -> Result[OrdersOverviewResponse]:
        where, params = where_clause([("customer_id = %s", (customer_id,))] if customer_id is not None else [])
        row = await self._db.fetch_one(self._SQL + where, params)
        if row is None:
            return Result.success(OrdersOverviewResponse(0, 0, 0, 0, 0, 0, Decimal("0")))
        return Result.success(
            OrdersOverviewResponse(
                total_orders=int(row["total_orders"]),
                pending_stock_count=int(row["pending_stock_count"]),
                confirmed_count=int(row["confirmed_count"]),
                shipped_count=int(row["shipped_count"]),
                delivered_count=int(row["delivered_count"]),
                rejected_or_cancelled_count=int(row["rejected_or_cancelled_count"]),
                confirmed_revenue=Decimal(str(row["confirmed_revenue"])),
            )
        )


def register_get_orders_overview_endpoint(
    router: APIRouter, handler: Callable[[UUID | None], Awaitable[Result[OrdersOverviewResponse]]]
) -> None:
    @router.get("/api/orders/overview")
    async def get_orders_overview(
        auth: AuthContext = Depends(require_permission(ORDERS_READ)),
    ) -> Response:
        customer_id = None if ORDERS_MANAGE in auth.permissions else auth.user_id
        res = await handler(customer_id)
        if res.is_failure:
            return problem_response(res.error)
        ov = res.value
        return JSONResponse(
            status_code=200,
            content={
                "totalOrders": ov.total_orders,
                "pendingStockCount": ov.pending_stock_count,
                "confirmedCount": ov.confirmed_count,
                "shippedCount": ov.shipped_count,
                "deliveredCount": ov.delivered_count,
                "rejectedOrCancelledCount": ov.rejected_or_cancelled_count,
                "confirmedRevenue": to_money(ov.confirmed_revenue),
            },
        )
