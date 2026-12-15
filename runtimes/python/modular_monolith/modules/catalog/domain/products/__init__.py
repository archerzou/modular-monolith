from __future__ import annotations

from modular_monolith.modules.catalog.domain.products.catalog_errors import CatalogErrors
from modular_monolith.modules.catalog.domain.products.product import Product
from modular_monolith.modules.catalog.domain.products.product_discontinued_domain_event import (
    ProductDiscontinuedDomainEvent,
)
from modular_monolith.modules.catalog.domain.products.product_price_updated_domain_event import (
    ProductPriceUpdatedDomainEvent,
)
from modular_monolith.modules.catalog.domain.products.product_published_domain_event import ProductPublishedDomainEvent
from modular_monolith.modules.catalog.domain.products.product_status import ProductStatus

__all__ = [
    "CatalogErrors",
    "Product",
    "ProductDiscontinuedDomainEvent",
    "ProductPriceUpdatedDomainEvent",
    "ProductPublishedDomainEvent",
    "ProductStatus",
]
