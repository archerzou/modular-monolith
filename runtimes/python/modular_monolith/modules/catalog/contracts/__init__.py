from __future__ import annotations

from modular_monolith.modules.catalog.contracts.catalog_public_api import CatalogPublicApi
from modular_monolith.modules.catalog.contracts.product_discontinued_integration_event import (
    ProductDiscontinuedIntegrationEvent,
)
from modular_monolith.modules.catalog.contracts.product_price_updated_integration_event import (
    ProductPriceUpdatedIntegrationEvent,
)
from modular_monolith.modules.catalog.contracts.product_published_integration_event import (
    ProductPublishedIntegrationEvent,
)
from modular_monolith.modules.catalog.contracts.product_snapshot import ProductSnapshot

__all__ = [
    "CatalogPublicApi",
    "ProductDiscontinuedIntegrationEvent",
    "ProductPriceUpdatedIntegrationEvent",
    "ProductPublishedIntegrationEvent",
    "ProductSnapshot",
]
