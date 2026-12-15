from __future__ import annotations

from decimal import Decimal
from typing import Any
from uuid import UUID

from modular_monolith.common.database import ModuleDatabase
from modular_monolith.modules.catalog.database.schema import CATALOG_SCHEMA
from modular_monolith.modules.catalog.domain import Category, Product, ProductStatus

CATEGORY_SLUG_INDEX = "ix_categories_slug"
PRODUCT_SKU_INDEX = "ix_products_sku"


class CatalogDb(ModuleDatabase):
    """The catalog module database: its unit of work plus every query and write against the `catalog` schema."""

    def __init__(self, pool: Any) -> None:
        super().__init__(pool, "Catalog", CATALOG_SCHEMA, "CatalogDbContext")

    _CATEGORY_SELECT_BY_ID = "SELECT id, slug, name, description, created_at_utc FROM catalog.categories WHERE id = %s"

    _CATEGORY_EXISTS_BY_SLUG = "SELECT 1 FROM catalog.categories WHERE slug = %s LIMIT 1"

    _CATEGORY_INSERT = """
        INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)
        VALUES (%s, %s, %s, %s, %s)
    """

    async def get_category(self, category_id: UUID) -> Category | None:
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._CATEGORY_SELECT_BY_ID, (category_id,))
            row = await cur.fetchone()
        if row is None:
            return None
        cat = Category(
            category_id=row["id"],
            slug=row["slug"],
            name=row["name"],
            description=row["description"],
            created_at_utc=row["created_at_utc"],
        )
        scope.track(cat)
        return cat

    async def category_exists_by_slug(self, slug: str) -> bool:
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._CATEGORY_EXISTS_BY_SLUG, (slug,))
            return await cur.fetchone() is not None

    def insert_category(self, category: Category) -> None:
        scope = self.require_scope()
        scope.track(category)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._CATEGORY_INSERT,
                    (category.id, category.slug, category.name, category.description, category.created_at_utc),
                )

        scope.stage(_op)

    _PRODUCT_SELECT_FOR_UPDATE = """
        SELECT id, category_id, sku, name, description, unit_price, currency, weight_grams,
               status, created_at_utc, updated_at_utc
        FROM catalog.products
        WHERE id = %s
        FOR UPDATE
    """

    _PRODUCT_EXISTS_BY_SKU = "SELECT 1 FROM catalog.products WHERE sku = %s LIMIT 1"

    _PRODUCT_INSERT = """
        INSERT INTO catalog.products (
            id, category_id, sku, name, description, unit_price, currency, weight_grams,
            status, created_at_utc, updated_at_utc
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
    """

    _PRODUCT_UPDATE = """
        UPDATE catalog.products
        SET name = %s,
            description = %s,
            unit_price = %s,
            weight_grams = %s,
            status = %s,
            updated_at_utc = %s
        WHERE id = %s
    """

    async def get_product_for_update(self, product_id: UUID) -> Product | None:
        """The product under a row lock: a concurrent change of the same product waits for this transaction,
        then reads what it committed instead of writing a stale copy back."""
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._PRODUCT_SELECT_FOR_UPDATE, (product_id,))
            row = await cur.fetchone()
        if row is None:
            return None
        prod = Product(
            product_id=row["id"],
            category_id=row["category_id"],
            sku=row["sku"],
            name=row["name"],
            description=row["description"],
            unit_price=Decimal(str(row["unit_price"])),
            currency=row["currency"],
            weight_grams=int(row["weight_grams"]),
            status=ProductStatus(row["status"]),
            created_at_utc=row["created_at_utc"],
            updated_at_utc=row["updated_at_utc"],
        )
        scope.track(prod)
        return prod

    async def product_exists_by_sku(self, sku: str) -> bool:
        scope = self.require_scope()
        async with scope.conn.cursor() as cur:
            await cur.execute(self._PRODUCT_EXISTS_BY_SKU, (sku,))
            return await cur.fetchone() is not None

    def insert_product(self, product: Product) -> None:
        scope = self.require_scope()
        scope.track(product)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._PRODUCT_INSERT,
                    (
                        product.id,
                        product.category_id,
                        product.sku,
                        product.name,
                        product.description,
                        product.unit_price,
                        product.currency,
                        product.weight_grams,
                        str(product.status),
                        product.created_at_utc,
                        product.updated_at_utc,
                    ),
                )

        scope.stage(_op)

    def update_product(self, product: Product) -> None:
        scope = self.require_scope()
        scope.track(product)

        async def _op(conn: Any) -> None:
            async with conn.cursor() as cur:
                await cur.execute(
                    self._PRODUCT_UPDATE,
                    (
                        product.name,
                        product.description,
                        product.unit_price,
                        product.weight_grams,
                        str(product.status),
                        product.updated_at_utc,
                        product.id,
                    ),
                )

        scope.stage(_op)
