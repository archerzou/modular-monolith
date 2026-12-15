from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter

from modular_monolith.common.database import PostgresQueryExecutor
from modular_monolith.common.event_bus.events import EventBus
from modular_monolith.common.kernel import Clock
from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor
from modular_monolith.modules.catalog.contracts import CatalogPublicApi
from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
from modular_monolith.modules.catalog.database.migrations import apply_catalog_migrations
from modular_monolith.modules.catalog.domain import (
    ProductDiscontinuedDomainEvent,
    ProductPriceUpdatedDomainEvent,
    ProductPublishedDomainEvent,
)
from modular_monolith.modules.catalog.features.catalog_public_api_service import CatalogPublicApiService
from modular_monolith.modules.catalog.features.create_category import (
    CreateCategoryCommand,
    CreateCategoryCommandHandler,
    register_create_category_endpoint,
)
from modular_monolith.modules.catalog.features.create_product import (
    CreateProductCommand,
    CreateProductCommandHandler,
    register_create_product_endpoint,
)
from modular_monolith.modules.catalog.features.discontinue_product import (
    DiscontinueProductCommandHandler,
    ProductDiscontinuedDomainEventHandler,
    register_discontinue_product_endpoint,
)
from modular_monolith.modules.catalog.features.get_categories import (
    GetCategoriesQueryHandler,
    register_get_categories_endpoint,
)
from modular_monolith.modules.catalog.features.get_product_by_id import (
    GetProductByIdQueryHandler,
    register_get_product_by_id_endpoint,
)
from modular_monolith.modules.catalog.features.publish_product import (
    ProductPublishedDomainEventHandler,
    PublishProductCommandHandler,
    register_publish_product_endpoint,
)
from modular_monolith.modules.catalog.features.search_products import (
    SearchProductsQueryHandler,
    register_search_products_endpoint,
)
from modular_monolith.modules.catalog.features.update_product_details import (
    UpdateProductDetailsCommandHandler,
    register_update_product_details_endpoint,
)
from modular_monolith.modules.catalog.features.update_product_price import (
    ProductPriceUpdatedDomainEventHandler,
    UpdateProductPriceCommandHandler,
    register_update_product_price_endpoint,
)


@dataclass(frozen=True)
class CatalogModule:
    router: APIRouter
    db: CatalogDb
    outbox: OutboxProcessor
    public_api: CatalogPublicApi
    create_category: Callable[..., Awaitable[Any]]
    create_product: Callable[..., Awaitable[Any]]
    get_categories: Callable[..., Awaitable[Any]]


def build_catalog_module(
    pool: Any,
    query_executor: PostgresQueryExecutor,
    event_bus: EventBus,
    clock: Clock,
    outbox_options: OutboxOptions,
) -> CatalogModule:
    db = CatalogDb(pool)
    create_cat_h = CreateCategoryCommandHandler(clock, db)
    create_prod_h = CreateProductCommandHandler(clock, db)
    publish_h = PublishProductCommandHandler(clock, db)
    update_details_h = UpdateProductDetailsCommandHandler(clock, db)
    update_price_h = UpdateProductPriceCommandHandler(clock, db)
    discontinue_h = DiscontinueProductCommandHandler(clock, db)
    get_cats_q = GetCategoriesQueryHandler(query_executor)
    get_prod_q = GetProductByIdQueryHandler(query_executor)
    search_q = SearchProductsQueryHandler(query_executor)
    public_api = CatalogPublicApiService(query_executor)
    pub_ev_h = ProductPublishedDomainEventHandler(event_bus)
    price_ev_h = ProductPriceUpdatedDomainEventHandler(event_bus)
    disc_ev_h = ProductDiscontinuedDomainEventHandler(event_bus)
    db.on(ProductPublishedDomainEvent, "ProductPublishedDomainEventHandler", pub_ev_h.handle)
    db.on(ProductPriceUpdatedDomainEvent, "ProductPriceUpdatedDomainEventHandler", price_ev_h.handle)
    db.on(ProductDiscontinuedDomainEvent, "ProductDiscontinuedDomainEventHandler", disc_ev_h.handle)

    router = APIRouter(tags=["Catalog"])
    register_get_categories_endpoint(router, get_cats_q.handle)
    register_create_category_endpoint(router, create_cat_h.handle)
    register_search_products_endpoint(router, search_q.handle)
    register_get_product_by_id_endpoint(router, get_prod_q.handle)
    register_create_product_endpoint(router, create_prod_h.handle)
    register_publish_product_endpoint(router, db.transactional(publish_h.handle))
    register_update_product_details_endpoint(router, db.transactional(update_details_h.handle))
    register_update_product_price_endpoint(router, db.transactional(update_price_h.handle))
    register_discontinue_product_endpoint(router, db.transactional(discontinue_h.handle))

    return CatalogModule(
        router=router,
        db=db,
        outbox=OutboxProcessor(db, outbox_options),
        public_api=public_api,
        create_category=create_cat_h.handle,
        create_product=create_prod_h.handle,
        get_categories=get_cats_q.handle,
    )


__all__ = [
    "CatalogModule",
    "CreateCategoryCommand",
    "CreateProductCommand",
    "apply_catalog_migrations",
    "build_catalog_module",
]
