from __future__ import annotations

from collections.abc import Sequence
from decimal import Decimal
from uuid import UUID

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.modules.catalog.contracts import ProductSnapshot


class CatalogPublicApiService:
    _SQL = """
        SELECT id, sku, name, unit_price, currency, weight_grams
        FROM catalog.products
        WHERE id = ANY(%s) AND status = 'Active'
    """

    def __init__(self, db: PostgresQueryExecutor) -> None:
        self._db = db

    async def get_active_products_by_ids(self, product_ids: Sequence[UUID]) -> dict[UUID, ProductSnapshot]:
        if not product_ids:
            return {}
        rows = await self._db.fetch_all(self._SQL, (list(product_ids),))
        return {
            r["id"]: ProductSnapshot(
                product_id=r["id"],
                sku=str(r["sku"]),
                name=str(r["name"]),
                unit_price=Decimal(str(r["unit_price"])),
                currency=str(r["currency"]),
                weight_grams=int(r["weight_grams"]),
            )
            for r in rows
        }
