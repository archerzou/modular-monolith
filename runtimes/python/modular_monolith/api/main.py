from __future__ import annotations

import asyncio
import hashlib
import platform
import re
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from decimal import Decimal
from typing import Any
from uuid import UUID

from fastapi import Depends, FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from modular_monolith.common.auth import (
    AuthContext,
    ExternalIdentityInfo,
    Hs512JwtProvider,
    InMemoryCacheService,
    OidcJwtVerifier,
)
from modular_monolith.common.config import AppSettings
from modular_monolith.common.database import (
    ModuleDatabase,
    PostgresQueryExecutor,
    check_schemas_readiness,
    create_async_pool,
    verify_zero_public_schema_tables,
)
from modular_monolith.common.event_bus import (
    EventBusConfig,
    EventBusDiagnostics,
    EventBusOptions,
    RabbitMqOptions,
    create_event_bus,
)
from modular_monolith.common.kernel import system_clock
from modular_monolith.common.metrics import HTTP_SERVER_REQUEST_DURATION, metrics
from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor
from modular_monolith.common.telemetry import OtlpHttpExporter, trace_span
from modular_monolith.common.web import (
    FixedWindowRateLimiter,
    RequestBodyLimitMiddleware,
    format_utc,
    no_content_response,
    register_exception_handlers,
    require_permission,
)
from modular_monolith.modules.catalog import (
    CatalogModule,
    CreateCategoryCommand,
    CreateProductCommand,
    apply_catalog_migrations,
    build_catalog_module,
)
from modular_monolith.modules.inventory import apply_inventory_migrations, build_inventory_module
from modular_monolith.modules.orders import apply_orders_migrations, build_orders_module
from modular_monolith.modules.shipments import apply_shipments_migrations, build_shipments_module
from modular_monolith.modules.users import (
    RegisterUserCommand,
    UsersModule,
    UsersPermissionService,
    apply_users_migrations,
    build_users_module,
)

REQUIRED_SCHEMAS: tuple[str, ...] = ("users", "catalog", "inventory", "orders", "shipments")
OTEL_SIGNALS: list[str] = ["Traces", "Metrics", "Logs"]


@dataclass(frozen=True)
class DemoPersonaDescriptor:
    label: str
    role: str
    email: str
    password: str
    first_name: str
    last_name: str
    summary: str


DEMO_PERSONAS: tuple[DemoPersonaDescriptor, ...] = (
    DemoPersonaDescriptor(
        label="Platform Admin",
        role="Admin",
        email="admin@example.com",
        password="Demo!Admin123",
        first_name="Elena",
        last_name="Vance",
        summary="Full access across Users, Catalog, Inventory, Orders, Shipments, and System telemetry.",
    ),
    DemoPersonaDescriptor(
        label="Catalog Manager",
        role="CatalogManager",
        email="catalog@example.com",
        password="Demo!Catalog123",
        first_name="Marcus",
        last_name="Chen",
        summary="Manages categories, SKUs, pricing, and product lifecycle transitions.",
    ),
    DemoPersonaDescriptor(
        label="Warehouse Operator",
        role="WarehouseOperator",
        email="warehouse@example.com",
        password="Demo!Warehouse123",
        first_name="Sora",
        last_name="Takahashi",
        summary="Manages warehouse stock, restocks, picking, packing, carrier dispatch, and delivery.",
    ),
    DemoPersonaDescriptor(
        label="B2B Buyer",
        role="Customer",
        email="buyer@example.com",
        password="Demo!Buyer123",
        first_name="Liam",
        last_name="O'Connor",
        summary="Browses active SKUs, submits purchase orders, and tracks or cancels orders.",
    ),
)


async def _seed_demo_workspace(users: UsersModule, catalog_app: CatalogModule) -> None:
    for persona in DEMO_PERSONAS:
        await users.seed_user(
            RegisterUserCommand(
                email=persona.email,
                password=persona.password,
                first_name=persona.first_name,
                last_name=persona.last_name,
            ),
            persona.role,
        )

    existing_cats = await catalog_app.get_categories()
    if existing_cats.is_success and len(existing_cats.value) > 0:
        return

    compute_cat = await catalog_app.create_category(
        CreateCategoryCommand(
            slug="compute-nodes",
            name="Compute & Rack Nodes",
            description="High-density rack servers and AI inference blade units.",
        )
    )
    network_cat = await catalog_app.create_category(
        CreateCategoryCommand(
            slug="optical-networking",
            name="Optical Networking",
            description="Top-of-rack switches, transceivers, and low-latency interconnects.",
        )
    )
    edge_cat = await catalog_app.create_category(
        CreateCategoryCommand(
            slug="industrial-edge",
            name="Industrial Edge Gateways",
            description="Ruggedized telemetry gateways and DIN-rail sensor controllers.",
        )
    )

    if compute_cat.is_success:
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=compute_cat.value,
                sku="SRV-BLADE-X2",
                name="Rackmount Blade Server X2 (64-Core)",
                description="Dual-socket 2U rackmount compute node with redundant NVMe bays.",
                unit_price=Decimal("4250.00"),
                currency="USD",
                weight_grams=14800,
                publish_immediately=True,
            )
        )
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=compute_cat.value,
                sku="GPU-MOD-H200",
                name="Tensor Accelerator Module 141GB",
                description="High-bandwidth PCIe Gen5 inference accelerator card — scarce allocation.",
                unit_price=Decimal("8900.00"),
                currency="USD",
                weight_grams=3200,
                publish_immediately=True,
            )
        )

    if network_cat.is_success:
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=network_cat.value,
                sku="SW-TOR-400G",
                name="32-Port 400GbE Top-of-Rack Switch",
                description="Non-blocking L2/L3 spine-leaf optical switch with redundant PSUs.",
                unit_price=Decimal("6100.00"),
                currency="USD",
                weight_grams=9400,
                publish_immediately=True,
            )
        )
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=network_cat.value,
                sku="OPT-QSFP-DD",
                name="400G QSFP-DD Optical Transceiver",
                description="Single-mode 2km optical transceiver module for data center fabrics.",
                unit_price=Decimal("390.00"),
                currency="USD",
                weight_grams=180,
                publish_immediately=True,
            )
        )

    if edge_cat.is_success:
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=edge_cat.value,
                sku="EDG-GW-PRO",
                name="Rugged Industrial Telemetry Gateway",
                description="IP67 fanless edge controller with dual LTE/5G uplink and Modbus/OPC-UA.",
                unit_price=Decimal("1150.00"),
                currency="USD",
                weight_grams=2100,
                publish_immediately=True,
            )
        )
        await catalog_app.create_product(
            CreateProductCommand(
                category_id=edge_cat.value,
                sku="EDG-NPU-MINI",
                name="Compact Vision Edge Unit (Draft)",
                description="Next-generation DIN-rail optical inspection unit awaiting final QA sign-off.",
                unit_price=Decimal("780.00"),
                currency="USD",
                weight_grams=950,
                publish_immediately=False,
            )
        )


async def _wait_for_seed_drain(
    outboxes: list[OutboxProcessor],
    diagnostics: EventBusDiagnostics,
    timeout_seconds: float = 8.0,
) -> None:
    """Drains the seed's outbox rows and bus deliveries so read models are ready at startup."""
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        claimed = 0
        for outbox in outboxes:
            claimed += await outbox.process_batch()
        idle = await diagnostics.wait_for_idle(0.2)
        if claimed == 0 and idle and not any(o.is_busy for o in outboxes):
            return
        await asyncio.sleep(0.025)


def _build_auth_resolver(
    settings: AppSettings,
    jwt_provider: Hs512JwtProvider,
    oidc_verifier: OidcJwtVerifier | None,
    permission_service: UsersPermissionService,
) -> Callable[[Request], Awaitable[AuthContext | None]]:
    async def _resolve(request: Request) -> AuthContext | None:
        raw_header = request.headers.get("authorization")
        if not raw_header or not raw_header.lower().startswith("bearer "):
            return None
        token = raw_header[7:].strip()
        if not token:
            return None

        if settings.is_oidc_mode:
            if oidc_verifier is None:
                return None
            payload = await asyncio.to_thread(oidc_verifier.verify_token, token)
        else:
            payload = jwt_provider.verify_token(token)
        if payload is None:
            return None

        raw_identity = str(payload.get("identity_id") or payload.get("sub") or payload.get("oid") or "").strip()
        if settings.is_oidc_mode:
            issuer, subject = payload.get("iss"), payload.get("sub")
            if not isinstance(issuer, str) or not issuer.strip() or not isinstance(subject, str) or not subject.strip():
                return None
            raw_identity = "oidc:" + hashlib.sha256((issuer + "\0" + subject).encode()).hexdigest()
        if not raw_identity:
            return None

        email = str(payload.get("email") or payload.get("preferred_username") or "").strip() or None

        if settings.is_oidc_mode and settings.oidc_auto_provision_users:
            resolved_email = email or f"{raw_identity.removeprefix('oidc:')}@external.idp.local"
            first_name = str(payload.get("given_name") or "").strip()
            last_name = str(payload.get("family_name") or "").strip()
            if not first_name:
                full_name = str(payload.get("name") or "").strip()
                if full_name:
                    parts = full_name.split(" ", 1)
                    first_name = parts[0]
                    last_name = last_name or (parts[1] if len(parts) > 1 else "User")
                else:
                    first_name = resolved_email.split("@")[0]
                    last_name = last_name or "User"

            perms_res = await permission_service.get_or_provision_external_user(
                ExternalIdentityInfo(
                    identity_id=raw_identity,
                    email=resolved_email.lower(),
                    first_name=first_name,
                    last_name=last_name or "User",
                )
            )
        else:
            perms_res = await permission_service.get_user_permissions(raw_identity)

        if perms_res.is_failure:
            return None

        return AuthContext(
            user_id=perms_res.value.user_id,
            identity_id=raw_identity,
            email=email,
            permissions=perms_res.value.permissions,
        )

    return _resolve


def create_app(settings: AppSettings | None = None) -> FastAPI:
    cfg = settings or AppSettings.from_env()
    pool = create_async_pool(cfg.database_dsn, cfg.pool_size_per_worker)
    query_executor = PostgresQueryExecutor(pool)
    clock = system_clock
    cache = InMemoryCacheService()
    jwt_provider = Hs512JwtProvider(
        issuer=cfg.jwt_issuer,
        audience=cfg.jwt_audience,
        secret_key=cfg.jwt_secret_key,
        expiration_minutes=cfg.jwt_expiration_minutes,
    )
    oidc_verifier = (
        OidcJwtVerifier(
            authority=cfg.oidc_authority or "",
            audience=cfg.oidc_audience,
            require_https_metadata=cfg.oidc_require_https_metadata,
            metadata_address=cfg.oidc_metadata_address,
        )
        if cfg.is_oidc_mode
        else None
    )
    otlp_exporter = OtlpHttpExporter(
        cfg.otel_service_name,
        cfg.otlp_http_endpoint,
        metric_interval_seconds=cfg.otel_metric_export_interval_ms / 1000,
    )

    bus_runtime = create_event_bus(
        EventBusConfig(
            transport=cfg.event_bus_transport,
            options=EventBusOptions(
                channel_capacity=cfg.event_bus_channel_capacity,
                max_delivery_attempts=cfg.event_bus_max_delivery_attempts,
                initial_retry_delay_ms=cfg.event_bus_initial_retry_delay_ms,
                consumer_concurrency=cfg.event_bus_consumer_concurrency,
            ),
            rabbitmq=RabbitMqOptions(
                connection_string=cfg.rabbitmq_connection_string,
                exchange=cfg.rabbitmq_exchange,
            ),
        )
    )
    event_bus, subscriptions, diagnostics = bus_runtime.bus, bus_runtime.subscriptions, bus_runtime.diagnostics
    outbox_options = OutboxOptions(
        cfg.outbox_max_attempts,
        cfg.outbox_retry_delay_seconds,
        cfg.outbox_retention_days,
        cfg.outbox_workers_per_module,
    )
    auth_rate_limit = FixedWindowRateLimiter(
        cfg.auth_rate_limit_permits, cfg.auth_rate_limit_window_seconds, cfg.trusted_proxies
    )

    users = build_users_module(
        pool, query_executor, event_bus, cache, clock, cfg, jwt_provider, outbox_options, auth_rate_limit
    )
    catalog = build_catalog_module(pool, query_executor, event_bus, clock, outbox_options)
    inventory = build_inventory_module(pool, query_executor, event_bus, subscriptions, clock, outbox_options)
    orders = build_orders_module(
        pool, query_executor, catalog.public_api, event_bus, subscriptions, clock, outbox_options
    )
    shipments = build_shipments_module(pool, query_executor, event_bus, subscriptions, clock, outbox_options)

    module_dbs: list[ModuleDatabase] = [users.db, catalog.db, inventory.db, orders.db, shipments.db]
    outboxes: list[OutboxProcessor] = [m.outbox for m in (users, catalog, inventory, orders, shipments)]

    @asynccontextmanager
    async def _lifespan(_app: FastAPI) -> AsyncIterator[None]:
        await pool.open(wait=True)
        await otlp_exporter.start()

        if cfg.apply_migrations_on_startup:
            await apply_users_migrations(pool)
            await apply_catalog_migrations(pool)
            await apply_inventory_migrations(pool)
            await apply_orders_migrations(pool)
            await apply_shipments_migrations(pool)
            await verify_zero_public_schema_tables(pool)

        await event_bus.start()
        for outbox in outboxes:
            await outbox.start()

        if cfg.seed_demo_data:
            inventory.enable_demo_opening_stock()
            await _seed_demo_workspace(users, catalog)
            await _wait_for_seed_drain(outboxes, diagnostics)

        try:
            yield
        finally:
            for outbox in outboxes:
                await outbox.stop()
            await event_bus.stop()
            await otlp_exporter.stop()
            await pool.close()

    app = FastAPI(
        title="Modular Monolith",
        version="1.0.0",
        openapi_url="/openapi/v1.json",
        lifespan=_lifespan,
    )
    app.state.auth_resolver = _build_auth_resolver(cfg, jwt_provider, oidc_verifier, users.permission_service)

    register_exception_handlers(app)

    # Added first, so it runs inside CORS and tracing: a 413 still carries their headers and is traced.
    app.add_middleware(RequestBodyLimitMiddleware)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=cfg.cors_allowed_origins,
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS"],
        allow_headers=["*"],
    )

    app.add_middleware(W3cTracingMiddleware)

    # System Endpoints (6 total including /openapi/v1.json)
    @app.get("/health", tags=["System"])
    async def get_health() -> dict[str, Any]:
        return {"status": "Healthy", "totalDurationMs": 0.05, "checks": []}

    @app.get("/ready", tags=["System"])
    async def get_ready() -> JSONResponse:
        healthy, total_ms, checks = await check_schemas_readiness(pool, REQUIRED_SCHEMAS)
        return JSONResponse(
            status_code=200 if healthy else 503,
            content={
                "status": "Healthy" if healthy else "Unhealthy",
                "totalDurationMs": total_ms,
                "checks": checks,
            },
        )

    # Anonymous: the web console reads the auth mode from here before sign-in. No error text or endpoints.
    @app.get("/api/system/architecture", tags=["System"])
    async def get_architecture() -> dict[str, Any]:
        snap = await diagnostics.snapshot()
        modules_info = sorted(
            (
                {"moduleName": m.module_name, "schemaName": m.schema_name, "dbContext": m.db_context_name}
                for m in module_dbs
            ),
            key=lambda x: x["moduleName"],
        )
        return {
            "service": "Modular Monolith",
            "runtime": f"Python {platform.python_version()} (FastAPI + psycopg3)",
            "databaseEngine": "PostgreSQL 18 (Schema-per-Module)",
            "messagingTransport": diagnostics.transport_name,
            "authentication": {
                "mode": cfg.auth_mode,
                "authorizationModel": "In-App RBAC (permissions resolved by the Users module)",
                "oidcAuthority": cfg.oidc_authority if cfg.is_oidc_mode else None,
            },
            "openTelemetry": {"otlpExporterEnabled": bool(cfg.otlp_endpoint), "signals": OTEL_SIGNALS},
            "modules": modules_info,
            "eventBus": {
                "transport": snap.transport,
                "totalPublished": snap.total_published,
                "totalDelivered": snap.total_delivered,
                "totalRetried": snap.total_retried,
                "totalDeadLettered": snap.total_dead_lettered,
                "activeInFlight": snap.active_in_flight,
                "subscriptions": [
                    {
                        "topicName": s.topic_name,
                        "eventTypeName": s.event_type_name,
                        "subscriptionName": s.subscription_name,
                        "handlerTypeName": s.handler_type_name,
                        "pendingMessages": s.pending_messages,
                        "deliveredCount": s.delivered_count,
                        "retriedCount": s.retried_count,
                        "deadLetteredCount": s.dead_lettered_count,
                    }
                    for s in snap.subscriptions
                ],
            },
        }

    # Always mapped: an empty list tells the console there is nothing to offer.
    @app.get("/api/system/demo-personas", tags=["System"])
    async def get_demo_personas() -> list[dict[str, str]]:
        if not cfg.seed_demo_data:
            return []
        return [
            {
                "label": p.label,
                "role": p.role,
                "email": p.email,
                "password": p.password,
                "firstName": p.first_name,
                "lastName": p.last_name,
                "summary": p.summary,
            }
            for p in DEMO_PERSONAS
        ]

    @app.get("/api/system/event-bus/dead-letters", tags=["System"])
    async def get_dead_letters(
        _auth: AuthContext = Depends(require_permission("system:read")),
    ) -> list[dict[str, Any]]:
        return [
            {
                "id": str(d.id),
                "eventId": str(d.event_id),
                "topicName": d.topic_name,
                "subscriptionName": d.subscription_name,
                "errorMessage": d.error_message,
                "attempts": d.attempts,
                "failedAtUtc": format_utc(d.failed_at_utc),
            }
            for d in diagnostics.dead_letters()
        ]

    @app.post("/api/system/event-bus/dead-letters/{dead_letter_id}/replay", status_code=204, tags=["System"])
    async def replay_dead_letter(
        dead_letter_id: str,
        _auth: AuthContext = Depends(require_permission("system:manage")),
    ) -> Response:
        try:
            parsed = UUID(dead_letter_id)
        except ValueError:
            return Response(status_code=404)
        if not await diagnostics.replay_dead_letter(parsed):
            return Response(status_code=404)
        return no_content_response()

    for module in (users, catalog, inventory, orders, shipments):
        app.include_router(module.router)

    return app


_ROUTE_PARAM = re.compile(r"\{(\w+)\}")


def _camel_param(match: re.Match[str]) -> str:
    head, *rest = match.group(1).split("_")
    return "{" + head + "".join(part.title() for part in rest) + "}"


def _record_request_duration(scope: Scope, status_code: int, started: float) -> None:
    """http.server.request.duration, labelled by route template ("/api/users/{id}"), never by raw path."""
    if not metrics.recording:
        return
    attributes = {"http.request.method": scope["method"], "http.response.status_code": str(status_code)}
    route = scope.get("route")
    path = getattr(route, "path", None)
    if isinstance(path, str):
        attributes["http.route"] = _ROUTE_PARAM.sub(_camel_param, path)
    metrics.record(HTTP_SERVER_REQUEST_DURATION, time.perf_counter() - started, attributes)


class W3cTracingMiddleware:
    """Runs each request in a server span continued from the incoming `traceparent`, returns the span's
    `traceparent` on the response and records the request duration.

    Written as a plain ASGI middleware. Starlette's `BaseHTTPMiddleware` (`@app.middleware("http")`) runs
    the rest of the application in a second task and copies the response through a memory stream for every
    request, which its own documentation advises against on a hot path."""

    def __init__(self, app: ASGIApp) -> None:
        self._app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self._app(scope, receive, send)
            return

        method, path = scope["method"], scope["path"]
        with trace_span(
            f"{method} {path}",
            kind=2,
            parent_traceparent=Headers(scope=scope).get("traceparent"),
            attributes={"http.request.method": method, "url.path": path},
        ) as span_ctx:
            started = time.perf_counter()

            async def send_traced(message: Message) -> None:
                if message["type"] == "http.response.start":
                    MutableHeaders(scope=message)["traceparent"] = span_ctx.to_traceparent()
                    _record_request_duration(scope, message["status"], started)
                await send(message)

            await self._app(scope, receive, send_traced)
