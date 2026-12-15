from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from uuid import UUID

from modular_monolith.common.domain import Entity, Result, new_uuid
from modular_monolith.modules.catalog.domain.products.catalog_errors import CatalogErrors
from modular_monolith.modules.catalog.domain.products.product_discontinued_domain_event import (
    ProductDiscontinuedDomainEvent,
)
from modular_monolith.modules.catalog.domain.products.product_price_updated_domain_event import (
    ProductPriceUpdatedDomainEvent,
)
from modular_monolith.modules.catalog.domain.products.product_published_domain_event import ProductPublishedDomainEvent
from modular_monolith.modules.catalog.domain.products.product_status import ProductStatus


def _round_money(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.01"))


class Product(Entity):
    def __init__(
        self,
        product_id: UUID,
        category_id: UUID,
        sku: str,
        name: str,
        description: str,
        unit_price: Decimal,
        currency: str,
        weight_grams: int,
        status: ProductStatus,
        created_at_utc: datetime,
        updated_at_utc: datetime,
    ) -> None:
        super().__init__()
        self.id = product_id
        self.category_id = category_id
        self.sku = sku
        self.name = name
        self.description = description
        self.unit_price = unit_price
        self.currency = currency
        self.weight_grams = weight_grams
        self.status = status
        self.created_at_utc = created_at_utc
        self.updated_at_utc = updated_at_utc

    @staticmethod
    def create_draft(
        category_id: UUID,
        sku: str,
        name: str,
        description: str,
        unit_price: Decimal,
        currency: str,
        weight_grams: int,
        created_at_utc: datetime,
    ) -> Result[Product]:
        rounded_price = _round_money(unit_price)
        if rounded_price <= Decimal("0"):
            return Result.failure(CatalogErrors.NON_POSITIVE_PRICE)
        clean_currency = currency.strip().upper() if currency and currency.strip() else "USD"
        return Result.success(
            Product(
                product_id=new_uuid(),
                category_id=category_id,
                sku=sku.strip().upper(),
                name=name.strip(),
                description=description.strip(),
                unit_price=rounded_price,
                currency=clean_currency,
                weight_grams=max(1, weight_grams),
                status=ProductStatus.DRAFT,
                created_at_utc=created_at_utc,
                updated_at_utc=created_at_utc,
            )
        )

    def publish(self, utc_now: datetime) -> Result[None]:
        if self.status == ProductStatus.DISCONTINUED:
            return Result.failure(CatalogErrors.CANNOT_PUBLISH_DISCONTINUED)
        if self.status == ProductStatus.ACTIVE:
            return Result.failure(CatalogErrors.ALREADY_PUBLISHED)
        if self.unit_price <= Decimal("0"):
            return Result.failure(CatalogErrors.NON_POSITIVE_PRICE)

        self.status = ProductStatus.ACTIVE
        self.updated_at_utc = utc_now
        self._raise(
            ProductPublishedDomainEvent(
                product_id=self.id,
                sku=self.sku,
                name=self.name,
                unit_price=self.unit_price,
                currency=self.currency,
            )
        )
        return Result.success()

    def update_details(self, name: str, description: str, weight_grams: int, utc_now: datetime) -> Result[None]:
        if self.status == ProductStatus.DISCONTINUED:
            return Result.failure(CatalogErrors.PRODUCT_DISCONTINUED)
        self.name = name.strip()
        self.description = description.strip()
        self.weight_grams = max(1, weight_grams)
        self.updated_at_utc = utc_now
        return Result.success()

    def update_price(self, new_unit_price: Decimal, utc_now: datetime) -> Result[None]:
        if self.status == ProductStatus.DISCONTINUED:
            return Result.failure(CatalogErrors.PRODUCT_DISCONTINUED)
        rounded = _round_money(new_unit_price)
        if rounded <= Decimal("0"):
            return Result.failure(CatalogErrors.NON_POSITIVE_PRICE)

        if self.unit_price == rounded:
            return Result.success()

        previous = self.unit_price
        self.unit_price = rounded
        self.updated_at_utc = utc_now
        if self.status == ProductStatus.ACTIVE:
            self._raise(
                ProductPriceUpdatedDomainEvent(
                    product_id=self.id,
                    sku=self.sku,
                    previous_unit_price=previous,
                    new_unit_price=self.unit_price,
                    currency=self.currency,
                )
            )
        return Result.success()

    def discontinue(self, utc_now: datetime) -> Result[None]:
        if self.status == ProductStatus.DISCONTINUED:
            return Result.failure(CatalogErrors.NOT_ACTIVE)
        was_active = self.status == ProductStatus.ACTIVE
        self.status = ProductStatus.DISCONTINUED
        self.updated_at_utc = utc_now
        if was_active:
            self._raise(ProductDiscontinuedDomainEvent(product_id=self.id, sku=self.sku))
        return Result.success()
