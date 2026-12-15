import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { getConnInfo } from "@hono/node-server/conninfo";
import { getSpanExporter, runWithSpan, setSpanExporter } from "../common/telemetry.js";
import { type IPermissionService, type PermissionsResponse } from "../common/auth/auth.js";
import { createEventBus } from "../common/event-bus/create-event-bus.js";
import type { EventBusDiagnostics } from "../common/event-bus/diagnostics.js";
import type { IEventBus } from "../common/event-bus/events.js";
import { fixedWindowRateLimit } from "../common/web/rate-limit.js";
import { Argon2idPasswordHasher } from "../common/auth/crypto.js";
import { createPgPool, DATABASE_POOL_SIZE, type PgPool, DbQueryExecutor, requireConnectionsPerModule, verifyZeroPublicSchemaTables } from "../common/database.js";
import { extractExternalIdentity, HmacJwtProvider, OidcJwtVerifier, readClaimString } from "../common/auth/jwt.js";
import { InMemoryCacheService } from "../common/auth/cache.js";
import { systemClock } from "../common/kernel.js";
import { effectiveOutboxWorkers, type ModuleOutboxProcessor, OutboxActivityTracker } from "../common/outbox/outbox.js";
import { ModuleSchemaRegistry } from "../common/migration.js";
import { type AppConfig } from "../common/config.js";
import { OtlpHttpExporter } from "../common/otel.js";
import { logger } from "../common/logger.js";
import { MetricNames, metrics } from "../common/metrics.js";
import { routePath } from "hono/route";
import { type AppHttpEnv, isMappedForAnotherMethod, requestBodyLimit, routingProblemResponse } from "../common/web/api-results.js";
import { type CatalogModuleRegistration, registerCatalogModule, migrateCatalogModule } from "../modules/catalog/index.js";
import { registerInventoryModule, migrateInventoryModule } from "../modules/inventory/index.js";
import { registerOrdersModule, migrateOrdersModule } from "../modules/orders/index.js";
import { registerShipmentsModule, migrateShipmentsModule } from "../modules/shipments/index.js";
import { registerUsersModule, type UsersModuleRegistration, migrateUsersModule } from "../modules/users/index.js";
import { createSystemRouter, DEMO_PERSONAS } from "./system.js";
import { buildOpenApiDocument } from "./openapi.js";
const PERMISSION_CACHE_TTL_MS = 60_000;

export interface AppRuntimeInstance {
  readonly app: Hono<AppHttpEnv>;
  readonly pool: PgPool;
  readonly eventBus: IEventBus;
  readonly eventBusDiagnostics: EventBusDiagnostics;
  readonly outboxProcessors: readonly ModuleOutboxProcessor[];
  /** Outbox workers each module runs in this process, after the connection pool guard. */
  readonly outboxWorkers: number;
  shutdown(): Promise<void>;
}

/** http.server.request.duration, labelled by route template ("/api/users/{id}"), never by raw path. */
function recordRequestDuration(method: string, matchedRoute: string, status: number, startedMs: number): void {
  if (!metrics.recording) {
    return;
  }
  const attributes: Record<string, string> = {
    "http.request.method": method,
    "http.response.status_code": status.toString(),
  };
  if (matchedRoute && matchedRoute !== "*" && matchedRoute !== "/*") {
    attributes["http.route"] = matchedRoute.replace(/:(\w+)/g, "{$1}");
  }
  metrics.record(MetricNames.httpServerRequestDuration, (performance.now() - startedMs) / 1000, attributes);
}

export async function bootstrapModularMonolithApp(config: AppConfig): Promise<AppRuntimeInstance> {
  if (config.otel.otlpEndpoint) {
    setSpanExporter(
      new OtlpHttpExporter(config.otel.otlpEndpoint, config.otel.serviceName, metrics, config.otel.metricExportIntervalMs),
    );
  }

  const poolMax = Math.max(1, Math.floor(DATABASE_POOL_SIZE / config.workers));
  const pool = createPgPool(config.database, poolMax);
  const dbQuery = new DbQueryExecutor(pool);
  const cacheService = new InMemoryCacheService();
  const clock = systemClock;
  const passwordHasher = new Argon2idPasswordHasher();
  const jwtProvider = new HmacJwtProvider(config.jwt);
  const oidcVerifier = config.isOidcMode ? new OidcJwtVerifier(config.oidc) : null;

  const schemaRegistry = new ModuleSchemaRegistry();
  const outboxActivityTracker = new OutboxActivityTracker();
  const { bus: eventBus, subscriptions, diagnostics } = createEventBus(config.eventBus);
  const outboxOptions = config.outbox;
  const authRateLimit = fixedWindowRateLimit({
    permitLimit: config.rateLimiting.authPermitLimit,
    windowSeconds: config.rateLimiting.authWindowSeconds,
    clientKey: (c) => {
      try {
        const peer = getConnInfo(c).remote.address;
        return peer ? config.trustedProxies.clientIp(peer, c.req.header("X-Forwarded-For")) : "unknown";
      } catch {
        return "unknown";
      }
    },
  });

  const usersModule = registerUsersModule({
    pool,
    dbQuery,
    eventBus,
    cacheService,
    clock,
    passwordHasher,
    jwtProvider,
    isOidcMode: config.isOidcMode,
    schemaRegistry,
    outboxActivityTracker,
    outboxOptions,
    authRateLimit,
  });

  const catalogModule = registerCatalogModule({
    pool,
    dbQuery,
    eventBus,
    clock,
    schemaRegistry,
    outboxActivityTracker,
    outboxOptions,
  });

  const inventoryModule = registerInventoryModule({
    pool,
    dbQuery,
    eventBus,
    subscriptions,
    clock,
    schemaRegistry,
    outboxActivityTracker,
    outboxOptions,
  });

  const ordersModule = registerOrdersModule({
    pool,
    dbQuery,
    eventBus,
    subscriptions,
    catalogPublicApi: catalogModule.catalogPublicApi,
    clock,
    schemaRegistry,
    outboxActivityTracker,
    outboxOptions,
  });

  const shipmentsModule = registerShipmentsModule({
    pool,
    dbQuery,
    eventBus,
    subscriptions,
    clock,
    schemaRegistry,
    outboxActivityTracker,
    outboxOptions,
  });

  const outboxProcessors: readonly ModuleOutboxProcessor[] = [
    usersModule.outboxProcessor,
    catalogModule.outboxProcessor,
    inventoryModule.outboxProcessor,
    ordersModule.outboxProcessor,
    shipmentsModule.outboxProcessor,
  ];

  try {
    requireConnectionsPerModule(poolMax, outboxProcessors.length, config.workers);
  } catch (err) {
    await pool.end();
    throw err;
  }

  if (config.applyMigrationsOnStartup) {
    await migrateUsersModule(pool);
    await migrateCatalogModule(pool);
    await migrateInventoryModule(pool);
    await migrateOrdersModule(pool);
    await migrateShipmentsModule(pool);
    await verifyZeroPublicSchemaTables(pool);
  }

  const outboxWorkers = effectiveOutboxWorkers(config.outbox.workers, poolMax, outboxProcessors.length);
  if (outboxWorkers !== config.outbox.workers) {
    logger.info(
      `Outbox workers per module: ${outboxWorkers} (Outbox__Workers=${config.outbox.workers}, limited by this process's pool of ${poolMax} connections)`,
    );
  }

  await eventBus.start();
  for (const processor of outboxProcessors) {
    processor.start(outboxWorkers);
  }

  if (config.seedDemoData) {
    inventoryModule.enableDemoOpeningStock();
    await seedDemoWorkspace({
      usersModule,
      catalogModule,
      outboxProcessors,
      diagnostics,
      outboxActivityTracker,
    });
  }

  const app = new Hono<AppHttpEnv>();

  app.onError((err, c) => {
    logger.error(`Unhandled exception on ${c.req.method} ${c.req.path}`, {
      "exception.message": err instanceof Error ? err.message : String(err),
      "exception.stacktrace": err instanceof Error ? (err.stack ?? "") : "",
    });
    return c.json(
      {
        type: "https://datatracker.ietf.org/doc/html/rfc9110#section-15.6.1",
        title: "Server failure",
        status: 500,
        detail: "An unexpected error occurred while processing your request.",
      },
      500,
      { "Content-Type": "application/problem+json; charset=utf-8" },
    );
  });

  // Unknown routes, unsupported methods and path ids that are not UUIDs answer with a ProblemDetails body.
  app.use("*", async (c, next) => {
    await next();
    if (c.res.status === 404 && !c.res.headers.get("content-type")) {
      c.res = routingProblemResponse(404);
    }
  });
  app.notFound((c) =>
    routingProblemResponse(isMappedForAnotherMethod(app.routes, c.req.method, c.req.path) ? 405 : 404),
  );

  const corsMiddleware = cors({
    origin: [...config.corsAllowedOrigins],
    allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  });
  // cors() appends `Vary: Origin` after the handler ran. Changing a header on a finished response makes Hono
  // rebuild it as a stream, which takes it off @hono/node-server's direct write. Requests that are not CORS
  // (no Origin header, not a preflight) get the same header set before the handler runs instead.
  app.use("*", async (c, next) => {
    if (c.req.method === "OPTIONS" || c.req.header("origin")) {
      return corsMiddleware(c, next);
    }
    c.header("Vary", "Origin");
    await next();
    // The routing 404/405 is built without the context, so it did not pick the header up.
    if (!c.res.headers.has("Vary")) {
      c.header("Vary", "Origin");
    }
    return;
  });

  // Distributed W3C traceparent + OpenTelemetry SERVER span middleware
  app.use("*", async (c, next) => {
    const incomingTraceParent = c.req.header("traceparent") ?? null;
    await runWithSpan(
      `${c.req.method} ${c.req.path}`,
      "SERVER",
      {
        "http.request.method": c.req.method,
        "url.path": c.req.path,
      },
      async (ctx) => {
        c.header("traceparent", ctx.traceParent);
        const started = performance.now();
        try {
          await next();
        } finally {
          recordRequestDuration(c.req.method, routePath(c, -1), c.res.status, started);
        }
      },
      incomingTraceParent,
    );
  });

  // Every endpoint reads at most a small JSON body; anything larger is refused before it is buffered or parsed.
  app.use("*", requestBodyLimit());

  // Bearer JWT / OIDC Authentication + 60-second RBAC permission cache
  app.use("*", async (c, next) => {
    const authHeader = c.req.header("authorization") ?? c.req.header("Authorization");
    if (!authHeader) {
      c.set("authError", "missing");
      await next();
      return;
    }

    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match || !match[1]) {
      c.set("authError", "invalid");
      await next();
      return;
    }

    const token = match[1].trim();
    const verifiedClaims = config.isOidcMode
      ? await oidcVerifier?.verifyToken(token)
      : await jwtProvider.verifyToken(token);

    if (!verifiedClaims) {
      c.set("authError", "invalid");
      await next();
      return;
    }

    const identityId = config.isOidcMode
      ? extractExternalIdentity(verifiedClaims, config.oidc)?.identityId
      : readClaimString(verifiedClaims, "nameid") ?? readClaimString(verifiedClaims, "sub");

    if (!identityId) {
      c.set("authError", "invalid");
      await next();
      return;
    }

    const permissions = await resolvePrincipalPermissions({
      identityId,
      verifiedClaims,
      config,
      cacheService,
      permissionService: usersModule.permissionService,
    });

    if (permissions) {
      c.set("principal", {
        userId: permissions.userId,
        identityId,
        email: readClaimString(verifiedClaims, "email"),
        permissions: permissions.permissions,
      });
    }

    await next();
  });

  app.route(
    "/",
    createSystemRouter({
      pool,
      config,
      schemaRegistry,
      eventBusDiagnostics: diagnostics,
    }),
  );
  app.route("/", usersModule.router);
  app.route("/", catalogModule.router);
  app.route("/", inventoryModule.router);
  app.route("/", ordersModule.router);
  app.route("/", shipmentsModule.router);

  const openApiDocument = buildOpenApiDocument(app.routes);
  app.get("/openapi/v1.json", (c) => c.json(openApiDocument, 200));

  return {
    app,
    pool,
    eventBus,
    eventBusDiagnostics: diagnostics,
    outboxProcessors,
    outboxWorkers,
    async shutdown(): Promise<void> {
      for (const processor of outboxProcessors) {
        await processor.stop();
      }
      await eventBus.stop();
      await getSpanExporter().shutdown();
      await pool.end();
    },
  };
}

async function resolvePrincipalPermissions(params: {
  identityId: string;
  verifiedClaims: Record<string, unknown>;
  config: AppConfig;
  cacheService: InMemoryCacheService;
  permissionService: IPermissionService;
}): Promise<PermissionsResponse | null> {
  const cacheKey = `auth:permissions:${params.identityId}`;
  const cached = params.cacheService.get<PermissionsResponse>(cacheKey);
  if (cached) {
    return cached;
  }

  let result = await params.permissionService.getUserPermissions(params.identityId);
  if (result.isFailure && params.config.isOidcMode && params.config.oidc.autoProvisionUsers) {
    const ext = extractExternalIdentity(params.verifiedClaims, params.config.oidc);
    if (ext) {
      result = await params.permissionService.getOrProvisionExternalUser(ext);
    }
  }

  if (result.isFailure) {
    return null;
  }

  params.cacheService.set(cacheKey, result.value, PERMISSION_CACHE_TTL_MS);
  return result.value;
}

async function seedDemoWorkspace(params: {
  usersModule: UsersModuleRegistration;
  catalogModule: CatalogModuleRegistration;
  outboxProcessors: readonly ModuleOutboxProcessor[];
  diagnostics: EventBusDiagnostics;
  outboxActivityTracker: OutboxActivityTracker;
}): Promise<void> {
  for (const persona of DEMO_PERSONAS) {
    await params.usersModule.seedUserWithRole(
      {
        email: persona.email,
        password: persona.password,
        firstName: persona.firstName,
        lastName: persona.lastName,
      },
      persona.role,
    );
  }

  const existingCats = await params.catalogModule.getCategoriesHandler.handle({});
  if (!existingCats.isSuccess || existingCats.value.length === 0) {
    const computeCat = await params.catalogModule.createCategoryHandler.handle({
      slug: "compute-nodes",
      name: "Compute & Rack Nodes",
      description: "High-density rack servers and AI inference blade units.",
    });

    const networkCat = await params.catalogModule.createCategoryHandler.handle({
      slug: "optical-networking",
      name: "Optical Networking",
      description: "Top-of-rack switches, transceivers, and low-latency interconnects.",
    });

    const edgeCat = await params.catalogModule.createCategoryHandler.handle({
      slug: "industrial-edge",
      name: "Industrial Edge Gateways",
      description: "Ruggedized telemetry gateways and DIN-rail sensor controllers.",
    });

    if (computeCat.isSuccess) {
      await params.catalogModule.createProductHandler.handle({
        categoryId: computeCat.value,
        sku: "SRV-BLADE-X2",
        name: "Rackmount Blade Server X2 (64-Core)",
        description: "Dual-socket 2U rackmount compute node with redundant NVMe bays.",
        unitPrice: 4250.0,
        currency: "USD",
        weightGrams: 14800,
        publishImmediately: true,
      });

      await params.catalogModule.createProductHandler.handle({
        categoryId: computeCat.value,
        sku: "GPU-MOD-H200",
        name: "Tensor Accelerator Module 141GB",
        description:
          "High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation.",
        unitPrice: 8900.0,
        currency: "USD",
        weightGrams: 3200,
        publishImmediately: true,
      });
    }

    if (networkCat.isSuccess) {
      await params.catalogModule.createProductHandler.handle({
        categoryId: networkCat.value,
        sku: "SW-TOR-400G",
        name: "32-Port 400GbE Top-of-Rack Switch",
        description: "Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs.",
        unitPrice: 6100.0,
        currency: "USD",
        weightGrams: 9400,
        publishImmediately: true,
      });

      await params.catalogModule.createProductHandler.handle({
        categoryId: networkCat.value,
        sku: "OPT-QSFP-DD",
        name: "400G QSFP-DD Optical Transceiver",
        description: "Single-mode 2km optical transceiver module for data center fabrics.",
        unitPrice: 390.0,
        currency: "USD",
        weightGrams: 180,
        publishImmediately: true,
      });
    }

    if (edgeCat.isSuccess) {
      await params.catalogModule.createProductHandler.handle({
        categoryId: edgeCat.value,
        sku: "EDG-GW-PRO",
        name: "Rugged Industrial Telemetry Gateway",
        description: "IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA.",
        unitPrice: 1150.0,
        currency: "USD",
        weightGrams: 2100,
        publishImmediately: true,
      });

      await params.catalogModule.createProductHandler.handle({
        categoryId: edgeCat.value,
        sku: "EDG-NPU-MINI",
        name: "Compact Vision Edge Unit (Draft)",
        description:
          "Next-generation DIN-rail optical inspection unit awaiting final QA sign-off.",
        unitPrice: 780.0,
        currency: "USD",
        weightGrams: 950,
        publishImmediately: false,
      });
    }
  }

  // Drain initial outbox + EventBus messages so orders.customers and inventory.stock_items are ready immediately
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    let batchTotal = 0;
    for (const p of params.outboxProcessors) {
      batchTotal += await p.processBatch();
    }
    const idle = await params.diagnostics.waitForIdle(150);
    if (batchTotal === 0 && idle && !params.outboxActivityTracker.isBusy) {
      break;
    }
    await delay(25);
  }
}
