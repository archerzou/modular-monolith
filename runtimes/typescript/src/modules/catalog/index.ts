import { CatalogDb } from "./database/catalog-db.js";
import { Hono } from "hono";
import type { Clock, DomainEventHandler } from "../../common/kernel.js";
import type { DbQueryExecutor } from "../../common/database.js";
import type { IEventBus } from "../../common/event-bus/events.js";
import { ModuleOutboxProcessor, type OutboxActivityTracker, type OutboxOptions, OutboxSerializerRegistry, OutboxWakeupSignal } from "../../common/outbox/outbox.js";
import { type ModuleSchemaRegistry } from "../../common/migration.js";
import { type PgPool } from "../../common/database.js";
import type { AppHttpEnv } from "../../common/web/api-results.js";
import { GetCategoriesQueryHandler, registerGetCategoriesEndpoint } from "./features/get-categories.js";
import { CreateCategoryCommandHandler, registerCreateCategoryEndpoint } from "./features/create-category.js";
import { CreateProductCommandHandler, registerCreateProductEndpoint } from "./features/create-product.js";
import { DiscontinueProductCommandHandler, createProductDiscontinuedDomainEventHandler, registerDiscontinueProductEndpoint } from "./features/discontinue-product.js";
import { GetProductByIdQueryHandler, registerGetProductByIdEndpoint } from "./features/get-product-by-id.js";
import { createProductPriceUpdatedDomainEventHandler, UpdateProductPriceCommandHandler, registerUpdateProductPriceEndpoint } from "./features/update-product-price.js";
import { createProductPublishedDomainEventHandler, PublishProductCommandHandler, registerPublishProductEndpoint } from "./features/publish-product.js";
import { SearchProductsQueryHandler, registerSearchProductsEndpoint } from "./features/search-products.js";
import { UpdateProductDetailsCommandHandler, registerUpdateProductDetailsEndpoint } from "./features/update-product-details.js";
import type { ProductDiscontinuedDomainEvent, ProductPriceUpdatedDomainEvent, ProductPublishedDomainEvent } from "./domain/index.js";
import type { ICatalogPublicApi } from "./contracts/catalog-public-api.js";

import { migrateCatalogModule } from "./database/migrations.js";
import { CATALOG_SCHEMA } from "./database/schema.js";

import { PgCatalogPublicApi } from "./features/catalog-public-api.js";

export { CATALOG_SCHEMA, migrateCatalogModule };

export interface CatalogModuleRegistration {
  readonly router: Hono<AppHttpEnv>;
  readonly outboxProcessor: ModuleOutboxProcessor;
  readonly catalogPublicApi: ICatalogPublicApi;
  readonly getCategoriesHandler: GetCategoriesQueryHandler;
  readonly createCategoryHandler: CreateCategoryCommandHandler;
  readonly createProductHandler: CreateProductCommandHandler;
}

export function registerCatalogModule(deps: {
  pool: PgPool;
  dbQuery: DbQueryExecutor;
  eventBus: IEventBus;
  clock: Clock;
  schemaRegistry: ModuleSchemaRegistry;
  outboxActivityTracker: OutboxActivityTracker;
  outboxOptions: OutboxOptions;
}): CatalogModuleRegistration {
  deps.schemaRegistry.register({
    moduleName: "Catalog",
    schemaName: CATALOG_SCHEMA,
    dbContext: "CatalogDbContext",
  });

  const wakeupSignal = new OutboxWakeupSignal();
  const db = new CatalogDb(deps.pool, wakeupSignal);

  const getCategoriesHandler = new GetCategoriesQueryHandler(deps.dbQuery);
  const createCategoryHandler = new CreateCategoryCommandHandler({
    db,
    clock: deps.clock,
  });
  const searchProductsHandler = new SearchProductsQueryHandler(deps.dbQuery);
  const getProductByIdHandler = new GetProductByIdQueryHandler(deps.dbQuery);
  const createProductHandler = new CreateProductCommandHandler({
    db,
    clock: deps.clock,
  });
  const publishProductHandler = new PublishProductCommandHandler({
    db,
    clock: deps.clock,
  });
  const updateProductDetailsHandler = new UpdateProductDetailsCommandHandler({
    db,
    clock: deps.clock,
  });
  const updateProductPriceHandler = new UpdateProductPriceCommandHandler({
    db,
    clock: deps.clock,
  });
  const discontinueProductHandler = new DiscontinueProductCommandHandler({
    db,
    clock: deps.clock,
  });

  const serializer = createCatalogOutboxSerializer();

  const domainHandlers: readonly DomainEventHandler[] = [
    createProductPublishedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ProductPublishedDomainEvent> as DomainEventHandler,
    createProductPriceUpdatedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ProductPriceUpdatedDomainEvent> as DomainEventHandler,
    createProductDiscontinuedDomainEventHandler({
      eventBus: deps.eventBus,
    }) as DomainEventHandler<ProductDiscontinuedDomainEvent> as DomainEventHandler,
  ];

  const outboxProcessor = new ModuleOutboxProcessor({
    pool: deps.pool,
    schemaName: CATALOG_SCHEMA,
    contextName: "CatalogDbContext",
    signal: wakeupSignal,
    serializer,
    activityTracker: deps.outboxActivityTracker,
    handlers: domainHandlers,
    options: deps.outboxOptions,
  });

  const router = createCatalogRouter({
    getCategoriesHandler,
    createCategoryHandler,
    searchProductsHandler,
    getProductByIdHandler,
    createProductHandler,
    publishProductHandler,
    updateProductDetailsHandler,
    updateProductPriceHandler,
    discontinueProductHandler,
  });

  const catalogPublicApi = new PgCatalogPublicApi(deps.pool);

  return {
    router,
    outboxProcessor,
    catalogPublicApi,
    getCategoriesHandler,
    createCategoryHandler,
    createProductHandler,
  };
}

export function createCatalogOutboxSerializer(): OutboxSerializerRegistry {
  const serializer = new OutboxSerializerRegistry();
  serializer.register("Catalog.ProductPublishedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Catalog.ProductPublishedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    productId: String(raw["productId"]),
    sku: String(raw["sku"]),
    name: String(raw["name"]),
    unitPrice: Number(raw["unitPrice"]),
    currency: String(raw["currency"]),
  }));
  serializer.register("Catalog.ProductPriceUpdatedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Catalog.ProductPriceUpdatedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    productId: String(raw["productId"]),
    sku: String(raw["sku"]),
    previousUnitPrice: Number(raw["previousUnitPrice"]),
    newUnitPrice: Number(raw["newUnitPrice"]),
    currency: String(raw["currency"]),
  }));
  serializer.register("Catalog.ProductDiscontinuedDomainEvent", (raw) => ({
    id: String(raw["id"]),
    eventType: "Catalog.ProductDiscontinuedDomainEvent",
    occurredOnUtc: new Date(String(raw["occurredOnUtc"])),
    productId: String(raw["productId"]),
    sku: String(raw["sku"]),
  }));
  return serializer;
}

export interface CatalogEndpointsDeps {
  readonly getCategoriesHandler: GetCategoriesQueryHandler;
  readonly createCategoryHandler: CreateCategoryCommandHandler;
  readonly searchProductsHandler: SearchProductsQueryHandler;
  readonly getProductByIdHandler: GetProductByIdQueryHandler;
  readonly createProductHandler: CreateProductCommandHandler;
  readonly publishProductHandler: PublishProductCommandHandler;
  readonly updateProductDetailsHandler: UpdateProductDetailsCommandHandler;
  readonly updateProductPriceHandler: UpdateProductPriceCommandHandler;
  readonly discontinueProductHandler: DiscontinueProductCommandHandler;
}

export function createCatalogRouter(deps: CatalogEndpointsDeps): Hono<AppHttpEnv> {
  const router = new Hono<AppHttpEnv>();

  registerGetCategoriesEndpoint(router, deps);
  registerCreateCategoryEndpoint(router, deps);
  registerSearchProductsEndpoint(router, deps);
  registerGetProductByIdEndpoint(router, deps);
  registerCreateProductEndpoint(router, deps);
  registerPublishProductEndpoint(router, deps);
  registerUpdateProductDetailsEndpoint(router, deps);
  registerUpdateProductPriceEndpoint(router, deps);
  registerDiscontinueProductEndpoint(router, deps);

  return router;
}
