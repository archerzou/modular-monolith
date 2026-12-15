from __future__ import annotations

import asyncio
import base64
import dataclasses
import hashlib
import itertools
import json
import os
import time
import unittest
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from decimal import Decimal
from typing import Any
from unittest.mock import patch
from uuid import UUID, uuid4


async def pool_stage_event(pool: Any, schema: str, event_type: str, event_id: UUID, payload: dict[str, Any]) -> None:
    assert schema in {"orders", "inventory"}
    async with pool.connection() as conn:
        await conn.execute(
            f"INSERT INTO {schema}.outbox_messages (id,type,content,occurred_on_utc) VALUES (%s,%s,%s::jsonb,now())",
            (event_id, event_type, json.dumps(payload)),
        )


TEST_DB_URL = os.environ.get("APP_TEST_DATABASE_URL", "").strip()
SKIP_REASON = "Set APP_TEST_DATABASE_URL to run PostgreSQL-backed integration tests."
TEST_EVENT_BUS = "RabbitMq" if os.environ.get("APP_TEST_EVENT_BUS", "").strip().lower() == "rabbitmq" else "InMemory"
TEST_RABBITMQ_URL = os.environ.get("APP_TEST_RABBITMQ_URL", "amqp://guest:guest@localhost:5672/").strip()


def _make_settings(
    *,
    seed_demo_data: bool = True,
    apply_migrations: bool = True,
    auth_mode: str = "LocalJwt",
    oidc_authority: str | None = None,
    oidc_require_https_metadata: bool = True,
    oidc_auto_provision: bool = True,
) -> Any:
    from modular_monolith.common.config import AppSettings

    return AppSettings(
        port=8080,
        database_dsn=TEST_DB_URL,
        apply_migrations_on_startup=apply_migrations,
        seed_demo_data=seed_demo_data,
        auth_mode=auth_mode,
        oidc_authority=(
            oidc_authority
            if oidc_authority is not None
            else ("https://idp.example.test" if auth_mode.lower() == "oidc" else None)
        ),
        oidc_audience="modular-monolith-web" if auth_mode.lower() == "oidc" else None,
        oidc_auto_provision_users=oidc_auto_provision,
        jwt_issuer="modular-monolith-api",
        jwt_audience="modular-monolith-web",
        jwt_secret_key="modular-monolith-integration-test-hs512-jwt-signing-secret-key-at-least-64b-2026!",
        jwt_expiration_minutes=120,
        event_bus_channel_capacity=256,
        event_bus_max_delivery_attempts=3,
        event_bus_initial_retry_delay_ms=10,
        event_bus_transport=TEST_EVENT_BUS,
        rabbitmq_connection_string=TEST_RABBITMQ_URL,
        outbox_retry_delay_seconds=0,
        auth_rate_limit_permits=10000,
        cors_allowed_origins=["http://localhost:3000"],
        otel_service_name="ModularMonolith.Api.Test",
        otlp_endpoint=None,
        otlp_http_endpoint=None,
        oidc_require_https_metadata=oidc_require_https_metadata,
    )


def _sign_custom_jwt(secret: str, payload: dict[str, Any]) -> str:
    import jwt as pyjwt

    return pyjwt.encode(payload, secret, algorithm="HS512")


def _poll_until(predicate: Callable[[], Any], timeout: float = 10.0, interval: float = 0.05) -> Any:
    deadline = time.monotonic() + timeout
    last_val: Any = None
    while time.monotonic() < deadline:
        last_val = predicate()
        if last_val:
            return last_val
        time.sleep(interval)
    return last_val


def _order_fulfilment_started(order_id: str) -> bool:
    import psycopg

    with psycopg.connect(TEST_DB_URL) as conn:
        row = conn.execute(
            "SELECT fulfilment_started_at_utc IS NOT NULL FROM orders.orders WHERE id = %s", (order_id,)
        ).fetchone()
    return bool(row and row[0])


def _customer_projection(user_id: str) -> tuple[Any, ...] | None:
    import psycopg

    with psycopg.connect(TEST_DB_URL) as conn:
        return conn.execute(
            "SELECT email, first_name, last_name, profile_updated_at_utc FROM orders.customers WHERE id = %s",
            (user_id,),
        ).fetchone()


def _dispatched_event_count(shipment_id: str) -> int:
    import psycopg

    with psycopg.connect(TEST_DB_URL) as conn:
        row = conn.execute(
            "SELECT COUNT(*) FROM shipments.outbox_messages "
            "WHERE type = 'ShipmentDispatchedDomainEvent.v1' AND content->>'shipmentId' = %s",
            (shipment_id,),
        ).fetchone()
    return int(row[0]) if row else 0


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class PresentationAndExceptionHandlerTests(unittest.TestCase):
    def test_presentation_helpers_and_all_exception_handlers(self) -> None:
        from fastapi import FastAPI, HTTPException
        from fastapi.testclient import TestClient
        from pydantic import BaseModel

        from modular_monolith.common.domain import Error, ValidationError, utc_now
        from modular_monolith.common.web import format_utc, problem_response, register_exception_handlers, to_money

        self.assertIsNone(format_utc(None))
        naive = datetime(2026, 1, 2, 3, 4, 5)
        self.assertEqual("2026-01-02T03:04:05Z", format_utc(naive))
        self.assertTrue((format_utc(utc_now()) or "").endswith("Z"))
        self.assertEqual(12.35, to_money(Decimal("12.346")))
        self.assertEqual(12.3, to_money(12.3))

        self.assertEqual(400, problem_response(ValidationError.create([Error.validation("F.Bad", "Bad")])).status_code)
        self.assertEqual(400, problem_response(Error.problem("P.Code", "Prob")).status_code)
        self.assertEqual(404, problem_response(Error.not_found("N.Code", "Missing")).status_code)
        self.assertEqual(409, problem_response(Error.conflict("C.Code", "Conflict")).status_code)
        self.assertEqual(500, problem_response(Error.failure("S.Code", "Server")).status_code)

        app = FastAPI()
        register_exception_handlers(app)

        class _Payload(BaseModel):
            count: int

        @app.post("/validate")
        async def _val(body: _Payload) -> dict[str, int]:
            return {"count": body.count}

        @app.get("/http-400")
        async def _http_400() -> None:
            raise HTTPException(status_code=400, detail="Bad param")

        @app.get("/http-404")
        async def _http_404() -> None:
            raise HTTPException(status_code=404, detail="Not here")

        @app.get("/http-403")
        async def _http_403() -> None:
            raise HTTPException(status_code=403, detail="Denied")

        @app.get("/boom")
        async def _boom() -> None:
            raise RuntimeError("unexpected crash")

        with TestClient(app, raise_server_exceptions=False) as client:
            r_val = client.post("/validate", json={"count": "not-an-int"})
            self.assertEqual(400, r_val.status_code)
            self.assertEqual("application/problem+json", r_val.headers["content-type"])
            self.assertTrue(len(r_val.json()["errors"]) >= 1)

            r_400 = client.get("/http-400")
            self.assertEqual(400, r_400.status_code)
            self.assertEqual("General.BadRequest", r_400.json()["title"])

            r_404 = client.get("/http-404")
            self.assertEqual(404, r_404.status_code)
            self.assertEqual("General.NotFound", r_404.json()["title"])

            r_403 = client.get("/http-403")
            self.assertEqual(403, r_403.status_code)

            r_500 = client.get("/boom")
            self.assertEqual(500, r_500.status_code)
            self.assertEqual("Server failure", r_500.json()["title"])


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class PostgresApiIntegrationTests(unittest.TestCase):
    client: Any
    settings: Any
    admin_headers: dict[str, str]
    catalog_headers: dict[str, str]
    warehouse_headers: dict[str, str]
    buyer_headers: dict[str, str]

    @classmethod
    def setUpClass(cls) -> None:
        from fastapi.testclient import TestClient

        from modular_monolith.api.main import create_app

        cls.settings = _make_settings(seed_demo_data=True, apply_migrations=True)
        app = create_app(cls.settings)
        cls.client = TestClient(app)
        cls.client.__enter__()

        cls.admin_headers = cls._login("admin@example.com", "Demo!Admin123")
        cls.catalog_headers = cls._login("catalog@example.com", "Demo!Catalog123")
        cls.warehouse_headers = cls._login("warehouse@example.com", "Demo!Warehouse123")
        cls.buyer_headers = cls._login("buyer@example.com", "Demo!Buyer123")

    @classmethod
    def tearDownClass(cls) -> None:
        if hasattr(cls, "client"):
            cls.client.__exit__(None, None, None)

    @classmethod
    def _login(cls, email: str, password: str) -> dict[str, str]:
        resp = cls.client.post("/api/users/login", json={"email": email, "password": password})
        assert resp.status_code == 200, f"Login failed for {email}: {resp.status_code} {resp.text}"
        token = resp.json()["accessToken"]
        return {"Authorization": f"Bearer {token}"}

    def _create_active_product_and_wait_stock(
        self,
        *,
        sku_prefix: str,
        initial_stock: int,
        reorder_threshold: int = 2,
        unit_price: float = 100.00,
        currency: str = "USD",
    ) -> tuple[str, str]:
        cats = self.client.get("/api/catalog/categories").json()
        cat_id = cats[0]["id"]
        sku = f"{sku_prefix}-{uuid4().hex[:6].upper()}"
        resp = self.client.post(
            "/api/catalog/products",
            headers=self.catalog_headers,
            json={
                "categoryId": cat_id,
                "sku": sku,
                "name": f"Product {sku}",
                "description": "Integration test SKU",
                "unitPrice": unit_price,
                "currency": currency,
                "weightGrams": 500,
                "publishImmediately": True,
            },
        )
        self.assertEqual(201, resp.status_code, resp.text)
        product_id = resp.json()["productId"]

        stock = _poll_until(
            lambda: (
                r.json() if (r := self.client.get(f"/api/inventory/stock/{product_id}")).status_code == 200 else None
            )
        )
        self.assertIsNotNone(stock, f"Stock item for {product_id} was not provisioned in time.")
        # Catalog no longer owns stock: a published product starts empty and the warehouse stocks it.
        self.assertEqual((0, 0), (stock["quantityOnHand"], stock["reorderThreshold"]))
        self._stock_product(product_id, initial_stock, reorder_threshold)
        return product_id, sku

    def _stock_product(self, product_id: str, quantity: int, reorder_threshold: int) -> None:
        resp = self.client.put(
            f"/api/inventory/stock/{product_id}/adjust",
            headers=self.warehouse_headers,
            json={"quantityDelta": quantity, "reorderThreshold": reorder_threshold, "reason": "Opening stock"},
        )
        self.assertEqual(204, resp.status_code, resp.text)

    def test_purchase_order_deliveries_increment_stock_once(self) -> None:
        product_id, sku = self._create_active_product_and_wait_stock(sku_prefix="INBOUND", initial_stock=2)
        route = "/api/inventory/purchase-orders"
        create = {"productId": product_id, "supplier": "  North Supply  ", "quantity": 9}
        headers = self.warehouse_headers
        self.assertEqual(401, self.client.get(route).status_code)
        self.assertEqual(403, self.client.get(route, headers=self.catalog_headers).status_code)
        self.assertEqual(403, self.client.post(route, headers=self.buyer_headers, json=create).status_code)
        self.assertEqual(400, self.client.post(route, headers=headers, json={**create, "supplier": " "}).status_code)
        self.assertEqual(
            404, self.client.post(route, headers=headers, json={**create, "productId": str(uuid4())}).status_code
        )
        self.assertEqual(404, self.client.post(f"{route}/{uuid4()}/cancel", headers=headers).status_code)
        self.assertEqual(
            404,
            self.client.post(
                f"{route}/{uuid4()}/receive", headers=headers, json={"quantity": 1, "receiptReference": "R1"}
            ).status_code,
        )
        created = self.client.post(route, headers=headers, json=create)
        self.assertEqual(201, created.status_code, created.text)
        order_id = created.json()["purchaseOrderId"]

        def row():
            page = self.client.get(route, headers=headers, params={"pageSize": 100}).json()
            return next(p for p in page["items"] if p["id"] == order_id)

        def receive(reference, qty):
            return self.client.post(
                f"{route}/{order_id}/receive", headers=headers, json={"receiptReference": reference, "quantity": qty}
            ).status_code

        self.assertEqual((sku, "North Supply", "Open"), (row()["sku"], row()["supplier"], row()["status"]))
        self.assertEqual(400, receive("Packing slip", 0))
        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(lambda _: receive("  R1  ", 4), range(2)))
        self.assertEqual([204, 204], results)
        self.assertEqual(("PartiallyReceived", 4), (row()["status"], row()["receivedQuantity"]))
        self.assertEqual(409, receive("R1", 2))
        self.assertEqual(409, receive("R2", 6))
        self.assertEqual(204, self.client.post(f"{route}/{order_id}/cancel", headers=headers).status_code)
        self.assertEqual(204, self.client.post(f"{route}/{order_id}/cancel", headers=headers).status_code)
        self.assertEqual(("Cancelled", 4), (row()["status"], row()["receivedQuantity"]))
        self.assertEqual(204, receive("R1", 4))
        self.assertEqual(409, receive("R2", 1))
        self.assertEqual(6, self.client.get(f"/api/inventory/stock/{product_id}").json()["quantityOnHand"])
        movements = self.client.get(
            "/api/inventory/movements", headers=headers, params={"productId": product_id}
        ).json()
        self.assertEqual([4], [m["quantityDelta"] for m in movements if m["reference"] == "R1"])

        order_id = self.client.post(route, headers=headers, json=create).json()["purchaseOrderId"]
        self.assertEqual(204, receive("R1", 9))
        self.assertEqual("Received", row()["status"])
        self.assertEqual(409, self.client.post(f"{route}/{order_id}/cancel", headers=headers).status_code)

    def test_01_system_health_ready_architecture_personas_openapi_and_w3c_tracing(self) -> None:
        trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
        incoming = f"00-{trace_id}-00f067aa0ba902b7-01"
        r_health = self.client.get("/health", headers={"traceparent": incoming})
        self.assertEqual(200, r_health.status_code)
        self.assertEqual("Healthy", r_health.json()["status"])
        self.assertIn(trace_id, r_health.headers.get("traceparent", ""))

        r_ready = self.client.get("/ready")
        self.assertEqual(200, r_ready.status_code)
        ready_body = r_ready.json()
        self.assertEqual("Healthy", ready_body["status"])
        self.assertEqual(5, len(ready_body["checks"]))

        r_openapi = self.client.get("/openapi/v1.json")
        self.assertEqual(200, r_openapi.status_code)
        self.assertIn("paths", r_openapi.json())

        r_personas = self.client.get("/api/system/demo-personas")
        self.assertEqual(200, r_personas.status_code)
        self.assertEqual(4, len(r_personas.json()))

        r_arch = self.client.get("/api/system/architecture")
        self.assertEqual(200, r_arch.status_code)
        arch = r_arch.json()
        self.assertEqual(5, len(arch["modules"]))
        self.assertEqual("LocalJwt", arch["authentication"]["mode"])
        self.assertGreaterEqual(len(arch["eventBus"]["subscriptions"]), 10)

        # Dead-letter replay RBAC and 404
        missing_dl = str(uuid4())
        self.assertEqual(401, self.client.post(f"/api/system/event-bus/dead-letters/{missing_dl}/replay").status_code)
        self.assertEqual(
            403,
            self.client.post(
                f"/api/system/event-bus/dead-letters/{missing_dl}/replay",
                headers=self.buyer_headers,
            ).status_code,
        )
        r_dl_404 = self.client.post(
            f"/api/system/event-bus/dead-letters/{missing_dl}/replay",
            headers=self.admin_headers,
        )
        self.assertEqual(404, r_dl_404.status_code)
        self.assertEqual(
            404,
            self.client.post(
                "/api/system/event-bus/dead-letters/not-a-guid/replay", headers=self.admin_headers
            ).status_code,
        )

        # The anonymous architecture view is redacted; dead letters need system:read.
        self.assertEqual("rabbitmq" if TEST_EVENT_BUS == "RabbitMq" else "in-memory", arch["eventBus"]["transport"])
        self.assertNotIn("otlpEndpoint", json.dumps(arch))
        self.assertNotIn("deadLetters", arch["eventBus"])
        self.assertEqual(401, self.client.get("/api/system/event-bus/dead-letters").status_code)
        self.assertEqual(
            403, self.client.get("/api/system/event-bus/dead-letters", headers=self.buyer_headers).status_code
        )
        r_dead = self.client.get("/api/system/event-bus/dead-letters", headers=self.admin_headers)
        self.assertEqual(200, r_dead.status_code)
        self.assertEqual([], r_dead.json())

    def test_02_users_auth_rbac_profile_and_role_management(self) -> None:
        # Auth edge cases -> 401
        self.assertEqual(401, self.client.get("/api/users/me").status_code)
        self.assertEqual(401, self.client.get("/api/users/me", headers={"Authorization": "Basic abc"}).status_code)
        self.assertEqual(401, self.client.get("/api/users/me", headers={"Authorization": "Bearer   "}).status_code)
        self.assertEqual(401, self.client.get("/api/users/me", headers={"Authorization": "Bearer invalid"}).status_code)

        # Token with missing identity/sub
        no_sub_tok = _sign_custom_jwt(
            self.settings.jwt_secret_key,
            {"iss": "modular-monolith-api", "aud": "modular-monolith-web", "exp": int(time.time()) + 600},
        )
        self.assertEqual(
            401,
            self.client.get("/api/users/me", headers={"Authorization": f"Bearer {no_sub_tok}"}).status_code,
        )

        # Token for non-existent user
        ghost_tok = _sign_custom_jwt(
            self.settings.jwt_secret_key,
            {
                "sub": str(uuid4()),
                "iss": "modular-monolith-api",
                "aud": "modular-monolith-web",
                "exp": int(time.time()) + 600,
            },
        )
        self.assertEqual(
            401,
            self.client.get("/api/users/me", headers={"Authorization": f"Bearer {ghost_tok}"}).status_code,
        )

        # Login failures
        r_bad_val = self.client.post("/api/users/login", json={"email": "bad", "password": ""})
        self.assertEqual(400, r_bad_val.status_code)
        r_bad_cred = self.client.post(
            "/api/users/login", json={"email": "admin@example.com", "password": "WrongPassword!"}
        )
        self.assertEqual(400, r_bad_cred.status_code)
        self.assertEqual("Users.InvalidCredentials", r_bad_cred.json()["title"])

        # Register validation, success, duplicate
        r_reg_bad = self.client.post(
            "/api/users/register",
            json={"email": "invalid", "password": "short", "firstName": "", "lastName": ""},
        )
        self.assertEqual(400, r_reg_bad.status_code)

        email = f"user-{uuid4().hex[:8]}@example.com"
        r_reg = self.client.post(
            "/api/users/register",
            json={"email": email, "password": "Demo!User123", "firstName": "Ada", "lastName": "Byron"},
        )
        self.assertEqual(201, r_reg.status_code)
        user_id = r_reg.json()["userId"]

        r_dup = self.client.post(
            "/api/users/register",
            json={"email": email, "password": "Demo!User123", "firstName": "Ada", "lastName": "Byron"},
        )
        self.assertEqual(409, r_dup.status_code)
        self.assertEqual("Users.EmailAlreadyInUse", r_dup.json()["title"])

        user_headers = self._login(email, "Demo!User123")
        r_me = self.client.get("/api/users/me", headers=user_headers)
        self.assertEqual(200, r_me.status_code)
        self.assertEqual(email, r_me.json()["email"])

        # Customer cannot list all users, admin can
        self.assertEqual(403, self.client.get("/api/users", headers=user_headers).status_code)
        r_users = self.client.get("/api/users", headers=self.admin_headers)
        self.assertEqual(200, r_users.status_code)
        users_page = r_users.json()
        self.assertEqual((1, 25, False), (users_page["page"], users_page["pageSize"], users_page["hasPreviousPage"]))
        self.assertGreaterEqual(users_page["totalCount"], 5)
        self.assertTrue(any(u["id"] == user_id for u in users_page["items"]))
        second = self.client.get("/api/users", headers=self.admin_headers, params={"page": 2, "pageSize": 1}).json()
        self.assertEqual((2, 1, True), (second["page"], second["pageSize"], second["hasPreviousPage"]))
        self.assertEqual(1, len(second["items"]))

        # Update own profile (validation error + success -> propagates to Orders customer projection)
        r_prof_bad = self.client.put(
            "/api/users/me/profile", headers=user_headers, json={"firstName": "", "lastName": ""}
        )
        self.assertEqual(400, r_prof_bad.status_code)
        self.assertEqual(
            204,
            self.client.put(
                "/api/users/me/profile",
                headers=user_headers,
                json={"firstName": "Augusta", "lastName": "Lovelace"},
            ).status_code,
        )
        r_me2 = self.client.get("/api/users/me", headers=user_headers)
        self.assertEqual("Augusta", r_me2.json()["firstName"])
        projected = _poll_until(lambda: row if (row := _customer_projection(user_id)) and row[1] == "Augusta" else None)
        self.assertIsNotNone(projected, "The profile update did not reach the Orders customer projection.")
        self.assertEqual((r_me2.json()["email"], "Augusta", "Lovelace"), projected[:3])
        self.assertIsNotNone(projected[3])

        # Role management RBAC + validation + invalid role + 404 + success + cache invalidation
        self.assertEqual(
            403,
            self.client.put(f"/api/users/{user_id}/role", headers=user_headers, json={"roleName": "Admin"}).status_code,
        )
        r_role_empty = self.client.put(f"/api/users/{user_id}/role", headers=self.admin_headers, json={"roleName": ""})
        self.assertEqual(400, r_role_empty.status_code)
        self.assertEqual(
            400,
            self.client.put(
                f"/api/users/{user_id}/role", headers=self.admin_headers, json={"roleName": "SuperHero"}
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.put(
                f"/api/users/{uuid4()}/role", headers=self.admin_headers, json={"roleName": "Admin"}
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.put(
                f"/api/users/{user_id}/role", headers=self.admin_headers, json={"roleName": "CatalogManager"}
            ).status_code,
        )
        # Immediately authorized as CatalogManager without re-login because cache was invalidated
        r_cat_create = self.client.post(
            "/api/catalog/categories",
            headers=user_headers,
            json={"slug": f"cat-{uuid4().hex[:6]}", "name": "Temp Cat", "description": "By promoted user"},
        )
        self.assertEqual(201, r_cat_create.status_code)

        # Invalid UUID triggers FastAPI RequestValidationError -> 400 ProblemDetails
        r_bad_uuid = self.client.put(
            "/api/users/not-a-uuid/role",
            headers=self.admin_headers,
            json={"roleName": "Customer"},
        )
        self.assertEqual(404, r_bad_uuid.status_code)
        self.assertEqual("application/problem+json", r_bad_uuid.headers["content-type"])
        self.assertEqual("General.NotFound", r_bad_uuid.json()["title"])

    def test_03_catalog_lifecycle_search_and_inventory_sync(self) -> None:
        r_cats = self.client.get("/api/catalog/categories")
        self.assertEqual(200, r_cats.status_code)
        self.assertGreaterEqual(len(r_cats.json()), 3)

        # Category errors & creation
        self.assertEqual(
            403,
            self.client.post(
                "/api/catalog/categories",
                headers=self.buyer_headers,
                json={"slug": "nope", "name": "Nope", "description": ""},
            ).status_code,
        )
        self.assertEqual(
            400,
            self.client.post(
                "/api/catalog/categories",
                headers=self.catalog_headers,
                json={"slug": "bad slug!", "name": "", "description": ""},
            ).status_code,
        )
        slug = f"optics-{uuid4().hex[:6]}"
        r_cat = self.client.post(
            "/api/catalog/categories",
            headers=self.catalog_headers,
            json={"slug": slug, "name": "Optics Test", "description": "Laser modules"},
        )
        self.assertEqual(201, r_cat.status_code)
        cat_id = r_cat.json()["categoryId"]
        self.assertEqual(
            409,
            self.client.post(
                "/api/catalog/categories",
                headers=self.catalog_headers,
                json={"slug": slug, "name": "Dup", "description": ""},
            ).status_code,
        )

        # Product creation errors (validation + missing category)
        self.assertEqual(
            400,
            self.client.post(
                "/api/catalog/products",
                headers=self.catalog_headers,
                json={
                    "categoryId": cat_id,
                    "sku": "bad sku!",
                    "name": "",
                    "unitPrice": 0,
                    "currency": "US",
                    "weightGrams": 0,
                },
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.post(
                "/api/catalog/products",
                headers=self.catalog_headers,
                json={
                    "categoryId": str(uuid4()),
                    "sku": f"MISS-{uuid4().hex[:5].upper()}",
                    "name": "Missing Cat",
                    "unitPrice": 10.00,
                    "currency": "USD",
                    "weightGrams": 100,
                    "publishImmediately": False,
                },
            ).status_code,
        )

        # Create draft product, then duplicate SKU -> 409
        sku = f"OPT-{uuid4().hex[:6].upper()}"
        r_prod = self.client.post(
            "/api/catalog/products",
            headers=self.catalog_headers,
            json={
                "categoryId": cat_id,
                "sku": sku,
                "name": "Optical Transceiver Draft",
                "description": "Draft unit",
                "unitPrice": 250.00,
                "currency": "USD",
                "weightGrams": 150,
                "publishImmediately": False,
            },
        )
        self.assertEqual(201, r_prod.status_code)
        prod_id = r_prod.json()["productId"]

        self.assertEqual(
            409,
            self.client.post(
                "/api/catalog/products",
                headers=self.catalog_headers,
                json={
                    "categoryId": cat_id,
                    "sku": sku,
                    "name": "Dup SKU",
                    "unitPrice": 250.00,
                    "currency": "USD",
                    "weightGrams": 150,
                    "publishImmediately": False,
                },
            ).status_code,
        )

        # Get by id & search with filters
        r_get = self.client.get(f"/api/catalog/products/{prod_id}")
        self.assertEqual(200, r_get.status_code)
        self.assertEqual("Draft", r_get.json()["status"])
        self.assertEqual(404, self.client.get(f"/api/catalog/products/{uuid4()}").status_code)

        r_search = self.client.get(
            "/api/catalog/products",
            params={"search": sku, "categoryId": cat_id, "status": "Draft", "page": 1, "pageSize": 5},
        )
        self.assertEqual(200, r_search.status_code)
        self.assertEqual(1, r_search.json()["totalCount"])

        # Update details (validation, 404, success)
        self.assertEqual(
            400,
            self.client.put(
                f"/api/catalog/products/{prod_id}",
                headers=self.catalog_headers,
                json={"name": "", "description": "", "weightGrams": 0},
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.put(
                f"/api/catalog/products/{uuid4()}",
                headers=self.catalog_headers,
                json={"name": "X", "description": "Y", "weightGrams": 100},
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.put(
                f"/api/catalog/products/{prod_id}",
                headers=self.catalog_headers,
                json={"name": "Optical Transceiver Pro", "description": "Updated", "weightGrams": 200},
            ).status_code,
        )

        # Publish draft -> active -> provisions stock in Inventory
        self.assertEqual(
            404,
            self.client.post(f"/api/catalog/products/{uuid4()}/publish", headers=self.catalog_headers).status_code,
        )
        self.assertEqual(
            204,
            self.client.post(f"/api/catalog/products/{prod_id}/publish", headers=self.catalog_headers).status_code,
        )
        self.assertEqual(
            409,
            self.client.post(f"/api/catalog/products/{prod_id}/publish", headers=self.catalog_headers).status_code,
        )

        stock = _poll_until(
            lambda: r.json() if (r := self.client.get(f"/api/inventory/stock/{prod_id}")).status_code == 200 else None
        )
        self.assertIsNotNone(stock)
        self.assertEqual((0, 0), (stock["quantityOnHand"], stock["reorderThreshold"]))
        self._stock_product(prod_id, 8, 2)
        self.assertEqual(8, self.client.get(f"/api/inventory/stock/{prod_id}").json()["quantityOnHand"])

        # Update price on active product (validation, 404, success -> emits ProductPriceUpdated)
        self.assertEqual(
            400,
            self.client.put(
                f"/api/catalog/products/{prod_id}/price",
                headers=self.catalog_headers,
                json={"unitPrice": 0},
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.put(
                f"/api/catalog/products/{uuid4()}/price",
                headers=self.catalog_headers,
                json={"unitPrice": 300.00},
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.put(
                f"/api/catalog/products/{prod_id}/price",
                headers=self.catalog_headers,
                json={"unitPrice": 299.95},
            ).status_code,
        )
        self.assertEqual(299.95, self.client.get(f"/api/catalog/products/{prod_id}").json()["unitPrice"])

        # Discontinue active product -> Inventory marks stock discontinued -> restock rejected
        self.assertEqual(
            404,
            self.client.post(f"/api/catalog/products/{uuid4()}/discontinue", headers=self.catalog_headers).status_code,
        )
        self.assertEqual(
            204,
            self.client.post(f"/api/catalog/products/{prod_id}/discontinue", headers=self.catalog_headers).status_code,
        )
        self.assertEqual(
            400,
            self.client.post(f"/api/catalog/products/{prod_id}/discontinue", headers=self.catalog_headers).status_code,
        )
        self.assertEqual(
            400,
            self.client.put(
                f"/api/catalog/products/{prod_id}",
                headers=self.catalog_headers,
                json={"name": "Nope", "description": "", "weightGrams": 100},
            ).status_code,
        )
        self.assertEqual(
            400,
            self.client.put(
                f"/api/catalog/products/{prod_id}/price",
                headers=self.catalog_headers,
                json={"unitPrice": 100.00},
            ).status_code,
        )

        discontinued_stock = _poll_until(
            lambda: (
                s if (s := self.client.get(f"/api/inventory/stock/{prod_id}").json()).get("isDiscontinued") else None
            )
        )
        self.assertIsNotNone(discontinued_stock)
        r_restock_disc = self.client.post(
            f"/api/inventory/stock/{prod_id}/restock",
            headers=self.warehouse_headers,
            json={"quantity": 10, "reference": "PO-999"},
        )
        self.assertEqual(400, r_restock_disc.status_code)
        self.assertEqual("Inventory.DiscontinuedProduct", r_restock_disc.json()["title"])

    def test_04_inventory_restock_adjust_low_stock_and_movements(self) -> None:
        product_id, _sku = self._create_active_product_and_wait_stock(
            sku_prefix="INV", initial_stock=10, reorder_threshold=4
        )

        all_stock = self.client.get("/api/inventory/stock", params={"pageSize": 2}).json()
        self.assertEqual((1, 2, 2), (all_stock["page"], all_stock["pageSize"], len(all_stock["items"])))
        self.assertTrue(all_stock["hasNextPage"])
        low = self.client.get("/api/inventory/stock", params={"lowStockOnly": True}).json()
        self.assertTrue(all(item["isLowStock"] for item in low["items"]))
        self.assertEqual(404, self.client.get(f"/api/inventory/stock/{uuid4()}").status_code)

        # Restock RBAC + validation + 404 + success
        self.assertEqual(
            403,
            self.client.post(
                f"/api/inventory/stock/{product_id}/restock",
                headers=self.buyer_headers,
                json={"quantity": 5, "reference": "No"},
            ).status_code,
        )
        self.assertEqual(
            400,
            self.client.post(
                f"/api/inventory/stock/{product_id}/restock",
                headers=self.warehouse_headers,
                json={"quantity": 0, "reference": "Bad"},
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.post(
                f"/api/inventory/stock/{uuid4()}/restock",
                headers=self.warehouse_headers,
                json={"quantity": 5, "reference": "Missing"},
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.post(
                f"/api/inventory/stock/{product_id}/restock",
                headers=self.warehouse_headers,
                json={"quantity": 5, "reference": "PO-2026-01"},
            ).status_code,
        )

        # Adjust validation + 404 + negative below zero + low-stock trigger
        self.assertEqual(
            400,
            self.client.put(
                f"/api/inventory/stock/{product_id}/adjust",
                headers=self.warehouse_headers,
                json={"quantityDelta": -1, "reason": ""},
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.put(
                f"/api/inventory/stock/{uuid4()}/adjust",
                headers=self.warehouse_headers,
                json={"quantityDelta": 1, "reason": "Missing"},
            ).status_code,
        )
        self.assertEqual(
            400,
            self.client.put(
                f"/api/inventory/stock/{product_id}/adjust",
                headers=self.warehouse_headers,
                json={"quantityDelta": -999, "reason": "Too negative"},
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.put(
                f"/api/inventory/stock/{product_id}/adjust",
                headers=self.warehouse_headers,
                json={"quantityDelta": -12, "reorderThreshold": 5, "reason": "Cycle count variance"},
            ).status_code,
        )
        s = self.client.get(f"/api/inventory/stock/{product_id}").json()
        self.assertEqual(3, s["quantityOnHand"])
        self.assertTrue(s["isLowStock"])

        # Movements endpoint (auth + filtered)
        self.assertEqual(401, self.client.get("/api/inventory/movements").status_code)
        r_mov = self.client.get(
            "/api/inventory/movements",
            headers=self.warehouse_headers,
            params={"productId": product_id, "limit": 20},
        )
        self.assertEqual(200, r_mov.status_code)
        mov_types = {m["movementType"] for m in r_mov.json()}
        self.assertTrue({"Restock", "Adjustment"}.issubset(mov_types))
        self.assertNotIn("InitialStock", mov_types)

    def test_05_orders_happy_path_to_shipment_delivery_saga(self) -> None:
        product_id, _sku = self._create_active_product_and_wait_stock(
            sku_prefix="HAPPY", initial_stock=20, reorder_threshold=3, unit_price=125.00
        )

        # Duplicate product lines in request are consolidated (1 + 2 = 3)
        r_order = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "recipientName": "Receiving Dock A",
                "shippingStreet": "100 Main Street",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [
                    {"productId": product_id, "quantity": 1},
                    {"productId": product_id, "quantity": 2},
                ],
            },
        )
        self.assertEqual(201, r_order.status_code, r_order.text)
        order_id = r_order.json()["orderId"]

        confirmed = _poll_until(
            lambda: (
                o
                if (o := self.client.get(f"/api/orders/{order_id}", headers=self.buyer_headers).json())["status"]
                == "Confirmed"
                else None
            )
        )
        self.assertIsNotNone(confirmed)
        self.assertEqual(1, len(confirmed["items"]))
        self.assertEqual(3, confirmed["items"][0]["quantity"])
        self.assertEqual(375.0, confirmed["totalAmount"])

        # Orders list & overview & 404
        self.assertEqual(404, self.client.get(f"/api/orders/{uuid4()}", headers=self.buyer_headers).status_code)
        r_buyer_orders = self.client.get("/api/orders", headers=self.buyer_headers)
        self.assertEqual(200, r_buyer_orders.status_code)
        self.assertTrue(any(o["id"] == order_id for o in r_buyer_orders.json()["items"]))

        r_admin_orders = self.client.get(
            "/api/orders", headers=self.admin_headers, params={"status": "Confirmed", "page": 1, "pageSize": 10}
        )
        self.assertEqual(200, r_admin_orders.status_code)
        r_empty_page = self.client.get("/api/orders", headers=self.admin_headers, params={"mineOnly": True, "page": 99})
        self.assertEqual([], r_empty_page.json()["items"])

        r_overview = self.client.get("/api/orders/overview", headers=self.admin_headers)
        self.assertEqual(200, r_overview.status_code)
        self.assertGreaterEqual(r_overview.json()["totalOrders"], 1)

        # Wait for shipment creation by Shipments inbox
        shipment = _poll_until(
            lambda: next(
                (
                    s
                    for s in self.client.get(
                        "/api/shipments", headers=self.warehouse_headers, params={"status": "Pending"}
                    ).json()["items"]
                    if s["orderId"] == order_id
                ),
                None,
            )
        )
        self.assertIsNotNone(shipment)
        shipment_id = shipment["id"]

        other_email = f"other-{uuid4().hex}@example.test"
        password = "Demo!SeparateCustomer123"
        created = self.client.post(
            "/api/users/register",
            json={"email": other_email, "password": password, "firstName": "Another", "lastName": "Buyer"},
        )
        self.assertEqual(201, created.status_code)
        other_headers = self._login(other_email, password)
        self.assertEqual(404, self.client.get(f"/api/orders/{order_id}", headers=other_headers).status_code)
        self.assertEqual(404, self.client.post(f"/api/orders/{order_id}/cancel", headers=other_headers).status_code)
        overview = self.client.get("/api/orders/overview", headers=other_headers).json()
        self.assertEqual(0, overview["totalOrders"])
        self.assertEqual(0, overview["confirmedRevenue"])
        self.assertEqual([], self.client.get("/api/shipments", headers=other_headers).json()["items"])
        self.assertEqual(404, self.client.get(f"/api/shipments/{shipment_id}", headers=other_headers).status_code)
        self.assertEqual(200, self.client.get(f"/api/shipments/{shipment_id}", headers=self.buyer_headers).status_code)

        self.assertEqual(
            200, self.client.get(f"/api/shipments/{shipment_id}", headers=self.warehouse_headers).status_code
        )
        self.assertEqual(404, self.client.get(f"/api/shipments/{uuid4()}", headers=self.warehouse_headers).status_code)
        self.assertEqual(
            [],
            self.client.get("/api/shipments", headers=self.warehouse_headers, params={"status": "NoSuchStatus"}).json()[
                "items"
            ],
        )

        # RBAC check: customer cannot manage shipment
        self.assertEqual(
            403,
            self.client.post(f"/api/shipments/{shipment_id}/start-picking", headers=self.buyer_headers).status_code,
        )

        # Start picking (404, 204, 409)
        self.assertEqual(
            404, self.client.post(f"/api/shipments/{uuid4()}/start-picking", headers=self.warehouse_headers).status_code
        )
        self.assertEqual(
            204,
            self.client.post(f"/api/shipments/{shipment_id}/start-picking", headers=self.warehouse_headers).status_code,
        )
        self.assertEqual(
            409,
            self.client.post(f"/api/shipments/{shipment_id}/start-picking", headers=self.warehouse_headers).status_code,
        )

        # Pack (404, 204)
        self.assertEqual(
            404, self.client.post(f"/api/shipments/{uuid4()}/pack", headers=self.warehouse_headers).status_code
        )
        self.assertEqual(
            204, self.client.post(f"/api/shipments/{shipment_id}/pack", headers=self.warehouse_headers).status_code
        )

        # Dispatch (validation 400, 404, 204, 409)
        self.assertEqual(
            400,
            self.client.post(
                f"/api/shipments/{shipment_id}/dispatch",
                headers=self.warehouse_headers,
                json={"carrier": "", "trackingCode": None},
            ).status_code,
        )
        self.assertEqual(
            404,
            self.client.post(
                f"/api/shipments/{uuid4()}/dispatch",
                headers=self.warehouse_headers,
                json={"carrier": "FedEx", "trackingCode": "TRK-404"},
            ).status_code,
        )
        self.assertEqual(
            204,
            self.client.post(
                f"/api/shipments/{shipment_id}/dispatch",
                headers=self.warehouse_headers,
                json={"carrier": "FedEx Freight", "trackingCode": "FDX-2026-001"},
            ).status_code,
        )
        self.assertEqual(
            409,
            self.client.post(
                f"/api/shipments/{shipment_id}/dispatch",
                headers=self.warehouse_headers,
                json={"carrier": "FedEx", "trackingCode": "DUP"},
            ).status_code,
        )

        # Order transitions to Shipped & Inventory commits dispatched stock
        shipped_order = _poll_until(
            lambda: (
                o
                if (o := self.client.get(f"/api/orders/{order_id}", headers=self.buyer_headers).json())["status"]
                == "Shipped"
                else None
            )
        )
        self.assertIsNotNone(shipped_order)
        self.assertEqual("FedEx Freight", shipped_order["carrier"])
        self.assertEqual("FDX-2026-001", shipped_order["trackingCode"])

        committed_stock = _poll_until(
            lambda: (
                s
                if (s := self.client.get(f"/api/inventory/stock/{product_id}").json())["quantityReserved"] == 0
                and s["quantityOnHand"] == 17
                else None
            )
        )
        self.assertIsNotNone(committed_stock)

        # Cannot cancel shipped order -> 409
        self.assertEqual(
            409,
            self.client.post(
                f"/api/orders/{order_id}/cancel",
                headers=self.buyer_headers,
                json={"reason": "Too late"},
            ).status_code,
        )

        # Deliver (404, 204, 409) -> Order becomes Delivered
        self.assertEqual(
            404, self.client.post(f"/api/shipments/{uuid4()}/deliver", headers=self.warehouse_headers).status_code
        )
        self.assertEqual(
            204, self.client.post(f"/api/shipments/{shipment_id}/deliver", headers=self.warehouse_headers).status_code
        )
        self.assertEqual(
            409, self.client.post(f"/api/shipments/{shipment_id}/deliver", headers=self.warehouse_headers).status_code
        )

        delivered_order = _poll_until(
            lambda: (
                o
                if (o := self.client.get(f"/api/orders/{order_id}", headers=self.buyer_headers).json())["status"]
                == "Delivered"
                else None
            )
        )
        self.assertIsNotNone(delivered_order)

    def test_06_orders_stock_shortage_mixed_currency_and_validation(self) -> None:
        usd_prod, _ = self._create_active_product_and_wait_stock(
            sku_prefix="SHORT", initial_stock=2, reorder_threshold=1, currency="USD"
        )
        eur_prod, _ = self._create_active_product_and_wait_stock(
            sku_prefix="EURO", initial_stock=5, reorder_threshold=1, currency="EUR"
        )

        # Validation failure
        self.assertEqual(
            400,
            self.client.post(
                "/api/orders",
                headers=self.buyer_headers,
                json={
                    "shippingStreet": "",
                    "shippingCity": "",
                    "shippingCountry": "",
                    "shippingPostalCode": "",
                    "items": [{"productId": usd_prod, "quantity": 0}],
                },
            ).status_code,
        )

        # Unavailable product
        r_unavail = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "shippingStreet": "1 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{"productId": str(uuid4()), "quantity": 1}],
            },
        )
        self.assertEqual(400, r_unavail.status_code)
        self.assertEqual("Orders.ProductUnavailable", r_unavail.json()["title"])

        # Mixed currencies -> 400 Orders.MixedCurrencies
        r_mixed = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "shippingStreet": "1 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [
                    {"productId": usd_prod, "quantity": 1},
                    {"productId": eur_prod, "quantity": 1},
                ],
            },
        )
        self.assertEqual(400, r_mixed.status_code)
        self.assertEqual("Orders.MixedCurrencies", r_mixed.json()["title"])

        # Shortage -> Order becomes StockRejected via compensating saga
        r_short = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "shippingStreet": "1 Main",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{"productId": usd_prod, "quantity": 5}],
            },
        )
        self.assertEqual(201, r_short.status_code)
        short_order_id = r_short.json()["orderId"]

        rejected = _poll_until(
            lambda: (
                o
                if (o := self.client.get(f"/api/orders/{short_order_id}", headers=self.buyer_headers).json())["status"]
                == "StockRejected"
                else None
            )
        )
        self.assertIsNotNone(rejected)
        self.assertIn("requested 5", rejected["rejectionReason"])

    def test_07_order_cancellation_releases_stock_and_cancels_shipment(self) -> None:
        product_id, _ = self._create_active_product_and_wait_stock(
            sku_prefix="CANC", initial_stock=10, reorder_threshold=2
        )

        r_order = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "shippingStreet": "55 Elm St",
                "shippingCity": "Seattle",
                "shippingCountry": "USA",
                "shippingPostalCode": "98101",
                "items": [{"productId": product_id, "quantity": 4}],
            },
        )
        self.assertEqual(201, r_order.status_code)
        order_id = r_order.json()["orderId"]

        # Wait for confirmation AND pending shipment creation
        shipment = _poll_until(
            lambda: next(
                (
                    s
                    for s in self.client.get("/api/shipments", headers=self.warehouse_headers).json()["items"]
                    if s["orderId"] == order_id and s["status"] == "Pending"
                ),
                None,
            )
        )
        self.assertIsNotNone(shipment)
        shipment_id = shipment["id"]

        # Cancel unknown order -> 404
        self.assertEqual(404, self.client.post(f"/api/orders/{uuid4()}/cancel", headers=self.buyer_headers).status_code)

        # Cancel with no body -> 204, second cancel -> 409
        self.assertEqual(
            204, self.client.post(f"/api/orders/{order_id}/cancel", headers=self.buyer_headers).status_code
        )
        self.assertEqual(
            409, self.client.post(f"/api/orders/{order_id}/cancel", headers=self.buyer_headers).status_code
        )

        # Stock released and shipment cancelled
        released_stock = _poll_until(
            lambda: (
                s
                if (s := self.client.get(f"/api/inventory/stock/{product_id}").json())["quantityReserved"] == 0
                and s["availableQuantity"] == 10
                else None
            )
        )
        self.assertIsNotNone(released_stock)

        cancelled_ship = _poll_until(
            lambda: (
                s
                if (s := self.client.get(f"/api/shipments/{shipment_id}", headers=self.warehouse_headers).json())[
                    "status"
                ]
                == "Cancelled"
                else None
            )
        )
        self.assertIsNotNone(cancelled_ship)

    def test_08_concurrent_for_update_stock_reservation_prevents_overselling(self) -> None:
        product_id, _ = self._create_active_product_and_wait_stock(
            sku_prefix="CONC", initial_stock=5, reorder_threshold=1
        )

        def _place(_idx: int) -> str:
            resp = self.client.post(
                "/api/orders",
                headers=self.buyer_headers,
                json={
                    "shippingStreet": "99 Race St",
                    "shippingCity": "Denver",
                    "shippingCountry": "USA",
                    "shippingPostalCode": "80202",
                    "items": [{"productId": product_id, "quantity": 3}],
                },
            )
            assert resp.status_code == 201, resp.text
            return str(resp.json()["orderId"])

        with ThreadPoolExecutor(max_workers=4) as pool:
            order_ids = list(pool.map(_place, range(4)))

        def _fetch_all_settled() -> list[str] | None:
            statuses = [
                self.client.get(f"/api/orders/{oid}", headers=self.buyer_headers).json()["status"] for oid in order_ids
            ]
            return statuses if all(st in ("Confirmed", "StockRejected") for st in statuses) else None

        final_statuses = _poll_until(_fetch_all_settled, timeout=15.0)
        self.assertIsNotNone(final_statuses)
        self.assertEqual(1, final_statuses.count("Confirmed"))
        self.assertEqual(3, final_statuses.count("StockRejected"))

        stock = self.client.get(f"/api/inventory/stock/{product_id}").json()
        self.assertEqual(3, stock["quantityReserved"])
        self.assertEqual(2, stock["availableQuantity"])

    def test_10_review_hardening_idempotency_fulfilment_lock_and_customer_permissions(self) -> None:
        product_id, _ = self._create_active_product_and_wait_stock(
            sku_prefix="HARD", initial_stock=10, reorder_threshold=1
        )
        body = {
            "shippingStreet": "1 Retry Rd",
            "shippingCity": "Austin",
            "shippingCountry": "USA",
            "shippingPostalCode": "78701",
            "items": [{"productId": product_id, "quantity": 2}],
        }
        key_headers = {**self.buyer_headers, "Idempotency-Key": f"retry-{uuid4().hex}"}
        with ThreadPoolExecutor(max_workers=3) as workers:
            responses = list(
                workers.map(lambda _: self.client.post("/api/orders", headers=key_headers, json=body), range(3))
            )
        self.assertEqual([201, 201, 201], [r.status_code for r in responses])
        order_ids = {r.json()["orderId"] for r in responses}
        self.assertEqual(1, len(order_ids), "A retried request with the same key must return the same order.")
        order_id = order_ids.pop()
        self.assertEqual(order_id, self.client.post("/api/orders", headers=key_headers, json=body).json()["orderId"])
        too_long = self.client.post(
            "/api/orders", headers={**self.buyer_headers, "Idempotency-Key": "k" * 101}, json=body
        )
        self.assertEqual(400, too_long.status_code)
        self.assertIn("IdempotencyKey", json.dumps(too_long.json()))

        shipment = _poll_until(
            lambda: next(
                (
                    s
                    for s in self.client.get("/api/shipments", headers=self.warehouse_headers).json()["items"]
                    if s["orderId"] == order_id and s["status"] == "Pending"
                ),
                None,
            )
        )
        self.assertIsNotNone(shipment)
        self.assertEqual(
            204,
            self.client.post(
                f"/api/shipments/{shipment['id']}/start-picking", headers=self.warehouse_headers
            ).status_code,
        )
        # Wait for Orders to record the fulfilment start before cancelling, so the cancel cannot win the race.
        self.assertTrue(_poll_until(lambda: _order_fulfilment_started(order_id)))
        refused = self.client.post(f"/api/orders/{order_id}/cancel", headers=self.buyer_headers)
        self.assertEqual(409, refused.status_code)
        self.assertEqual("Orders.FulfilmentStarted", refused.json()["title"])
        self.assertEqual(
            "Confirmed", self.client.get(f"/api/orders/{order_id}", headers=self.buyer_headers).json()["status"]
        )

        # Customers see their own orders and shipments, not warehouse stock movements.
        self.assertEqual(403, self.client.get("/api/inventory/movements", headers=self.buyer_headers).status_code)

        # Two operators dispatch the same shipment at once: one wins, the other gets a 409, and the
        # shipment is dispatched (and its stock committed) once.
        with ThreadPoolExecutor(max_workers=2) as workers:
            raced = list(
                workers.map(
                    lambda _: self.client.post(
                        f"/api/shipments/{shipment['id']}/dispatch",
                        headers=self.warehouse_headers,
                        json={"carrier": "DHL"},
                    ),
                    range(2),
                )
            )
        self.assertEqual([204, 409], sorted(r.status_code for r in raced))
        lost = next(r for r in raced if r.status_code == 409)
        self.assertIn(lost.json()["title"], ("Shipments.ChangedConcurrently", "Shipments.InvalidTransition"))
        self.assertEqual(1, _dispatched_event_count(shipment["id"]))

    def test_11_reads_apply_each_optional_filter_only_when_it_is_set(self) -> None:
        product_id, sku = self._create_active_product_and_wait_stock(sku_prefix="FILTER", initial_stock=5)
        category_id = self.client.get(f"/api/catalog/products/{product_id}").json()["categoryId"]
        placed = self.client.post(
            "/api/orders",
            headers=self.buyer_headers,
            json={
                "shippingStreet": "5 Filter Lane",
                "shippingCity": "Austin",
                "shippingCountry": "USA",
                "shippingPostalCode": "78701",
                "items": [{"productId": product_id, "quantity": 1}],
            },
        )
        self.assertEqual(201, placed.status_code, placed.text)
        order_id = placed.json()["orderId"]
        order = _poll_until(
            lambda: (
                o
                if (o := self.client.get(f"/api/orders/{order_id}", headers=self.buyer_headers).json())["status"]
                == "Confirmed"
                else None
            )
        )
        self.assertIsNotNone(order)
        buyer_id = order["customerId"]
        shipment_id = _poll_until(
            lambda: next(
                (
                    s["id"]
                    for s in self.client.get("/api/shipments", headers=self.buyer_headers).json()["items"]
                    if s["orderId"] == order_id
                ),
                None,
            )
        )
        self.assertIsNotNone(shipment_id)

        stranger_email = f"stranger-{uuid4().hex}@example.test"
        registered = self.client.post(
            "/api/users/register",
            json={"email": stranger_email, "password": "Demo!Stranger123", "firstName": "No", "lastName": "Orders"},
        )
        self.assertEqual(201, registered.status_code, registered.text)
        stranger_headers = self._login(stranger_email, "Demo!Stranger123")

        def get(path: str, headers: dict[str, str] | None = None, **params: Any) -> Any:
            response = self.client.get(path, headers=headers, params=params)
            self.assertEqual(200, response.status_code, response.text)
            return response.json()

        def ids(page: dict[str, Any]) -> list[str]:
            return [item["id"] for item in page["items"]]

        # Repeated so the statements also run server-side prepared, which psycopg switches a statement to
        # after five runs on a connection.
        for _ in range(12):
            # Catalog search: every combination of its three filters finds the product and nothing else.
            everything = get("/api/catalog/products", pageSize=100)
            for by_search, by_category, by_status in itertools.product((False, True), repeat=3):
                params: dict[str, Any] = {"pageSize": 100}
                if by_search:
                    params["search"] = sku.lower()
                if by_category:
                    params["categoryId"] = category_id
                if by_status:
                    params["status"] = "Active"
                page = get("/api/catalog/products", **params)
                self.assertIn(product_id, ids(page), params)
                self.assertLessEqual(page["totalCount"], everything["totalCount"])
                if by_search:
                    self.assertEqual([product_id], ids(page))
                if by_category:
                    self.assertEqual({category_id}, {p["categoryId"] for p in page["items"]})
                if by_status:
                    self.assertEqual({"Active"}, {p["status"] for p in page["items"]})
                for miss in ({"search": "no-such-product"}, {"status": "Draft"}, {"categoryId": str(uuid4())}):
                    missed = get("/api/catalog/products", **{**params, "search": sku, **miss})
                    self.assertEqual((0, []), (missed["totalCount"], missed["items"]), miss)

            # Orders: the owner filter and the status filter, alone and together.
            all_orders = get("/api/orders", self.admin_headers, pageSize=100)
            self.assertIn(order_id, ids(all_orders))
            confirmed = get("/api/orders", self.admin_headers, pageSize=100, status="Confirmed")
            self.assertIn(order_id, ids(confirmed))
            self.assertEqual({"Confirmed"}, {o["status"] for o in confirmed["items"]})
            self.assertLessEqual(confirmed["totalCount"], all_orders["totalCount"])
            mine = get("/api/orders", self.buyer_headers, pageSize=100)
            self.assertIn(order_id, ids(mine))
            self.assertEqual({buyer_id}, {o["customerId"] for o in mine["items"]})
            mine_confirmed = get("/api/orders", self.buyer_headers, pageSize=100, status="Confirmed")
            self.assertIn(order_id, ids(mine_confirmed))
            self.assertEqual(
                {(buyer_id, "Confirmed")}, {(o["customerId"], o["status"]) for o in mine_confirmed["items"]}
            )
            self.assertNotIn(order_id, ids(get("/api/orders", self.buyer_headers, pageSize=100, status="Cancelled")))
            self.assertNotIn(order_id, ids(get("/api/orders", self.admin_headers, pageSize=100, status="Cancelled")))
            self.assertNotIn(order_id, ids(get("/api/orders", self.admin_headers, pageSize=100, mineOnly=True)))
            self.assertEqual(0, get("/api/orders", stranger_headers)["totalCount"])
            self.assertEqual(0, get("/api/orders", stranger_headers, status="Confirmed")["totalCount"])

            self.assertEqual(all_orders["totalCount"], get("/api/orders/overview", self.admin_headers)["totalOrders"])
            self.assertEqual(mine["totalCount"], get("/api/orders/overview", self.buyer_headers)["totalOrders"])
            self.assertEqual(0, get("/api/orders/overview", stranger_headers)["totalOrders"])

            self.assertEqual(order_id, get(f"/api/orders/{order_id}", self.admin_headers)["id"])
            self.assertEqual(order_id, get(f"/api/orders/{order_id}", self.buyer_headers)["id"])
            self.assertEqual(404, self.client.get(f"/api/orders/{order_id}", headers=stranger_headers).status_code)

            # Shipments: the status filter and the owner filter, alone and together.
            for headers in (self.warehouse_headers, self.buyer_headers):
                self.assertIn(shipment_id, ids(get("/api/shipments", headers, pageSize=100)))
                pending = get("/api/shipments", headers, pageSize=100, status="Pending")
                self.assertIn(shipment_id, ids(pending))
                self.assertEqual({"Pending"}, {s["status"] for s in pending["items"]})
                self.assertNotIn(shipment_id, ids(get("/api/shipments", headers, pageSize=100, status="Delivered")))
                self.assertEqual(shipment_id, get(f"/api/shipments/{shipment_id}", headers)["id"])
            self.assertEqual(0, get("/api/shipments", stranger_headers)["totalCount"])
            self.assertEqual(0, get("/api/shipments", stranger_headers, status="Pending")["totalCount"])
            self.assertEqual(
                404, self.client.get(f"/api/shipments/{shipment_id}", headers=stranger_headers).status_code
            )

            # Stock movements: with and without the product filter.
            recent = get("/api/inventory/movements", self.warehouse_headers, limit=200)
            of_product = get("/api/inventory/movements", self.warehouse_headers, productId=product_id, limit=200)
            self.assertTrue(of_product)
            self.assertEqual({product_id}, {m["productId"] for m in of_product})
            self.assertEqual([m for m in recent if m["productId"] == product_id], of_product)
            self.assertEqual([], get("/api/inventory/movements", self.warehouse_headers, productId=str(uuid4())))

    def test_09_oidc_mode_jit_provisioning_and_local_auth_disabled(self) -> None:
        import http.server
        import threading

        import jwt as pyjwt
        from cryptography.hazmat.primitives.asymmetric import ec
        from fastapi.testclient import TestClient

        from modular_monolith.api.main import create_app

        priv_key = ec.generate_private_key(ec.SECP256R1())
        pub_numbers = priv_key.public_key().public_numbers()
        kid = "modular-monolith-int-es256-1"
        jwk_doc = {
            "keys": [
                {
                    "kty": "EC",
                    "crv": "P-256",
                    "use": "sig",
                    "alg": "ES256",
                    "kid": kid,
                    "x": base64.urlsafe_b64encode(pub_numbers.x.to_bytes(32, "big")).rstrip(b"=").decode(),
                    "y": base64.urlsafe_b64encode(pub_numbers.y.to_bytes(32, "big")).rstrip(b"=").decode(),
                }
            ]
        }

        class _MockOidcHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                base_url = f"http://127.0.0.1:{self.server.server_address[1]}"
                if self.path == "/.well-known/openid-configuration":
                    body = json.dumps({"issuer": base_url, "jwks_uri": f"{base_url}/jwks"}).encode()
                elif self.path == "/jwks":
                    body = json.dumps(jwk_doc).encode()
                else:
                    self.send_response(404)
                    self.end_headers()
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: Any) -> None:
                return

        srv = http.server.HTTPServer(("127.0.0.1", 0), _MockOidcHandler)
        thread = threading.Thread(target=srv.serve_forever, daemon=True)
        thread.start()
        try:
            authority = f"http://127.0.0.1:{srv.server_address[1]}"
            oidc_settings = _make_settings(
                seed_demo_data=False,
                apply_migrations=False,
                auth_mode="Oidc",
                oidc_authority=authority,
                oidc_require_https_metadata=False,
                oidc_auto_provision=True,
            )
            oidc_app = create_app(oidc_settings)
            with TestClient(oidc_app) as client:
                r_arch = client.get("/api/system/architecture")
                self.assertEqual("Oidc", r_arch.json()["authentication"]["mode"])
                self.assertEqual(authority, r_arch.json()["authentication"]["oidcAuthority"])

                # Local register & login disabled in OIDC mode
                r_reg = client.post(
                    "/api/users/register",
                    json={"email": "x@example.com", "password": "Demo!User123", "firstName": "A", "lastName": "B"},
                )
                self.assertEqual(400, r_reg.status_code)
                self.assertEqual("Users.LocalAuthDisabled", r_reg.json()["title"])

                r_login = client.post("/api/users/login", json={"email": "x@example.com", "password": "Demo!User123"})
                self.assertEqual(400, r_login.status_code)
                self.assertEqual("Users.LocalAuthDisabled", r_login.json()["title"])

                exp = int(time.time()) + 600
                # Forged symmetric HS512 token MUST be rejected in OIDC mode
                forged = _sign_custom_jwt(
                    oidc_settings.jwt_secret_key,
                    {"sub": "forged", "iss": authority, "aud": "modular-monolith-web", "exp": exp},
                )
                self.assertEqual(
                    401,
                    client.get("/api/users/me", headers={"Authorization": f"Bearer {forged}"}).status_code,
                )

                def _sign_oidc(claims: dict[str, Any]) -> str:
                    return pyjwt.encode(claims, priv_key, algorithm="ES256", headers={"kid": kid})

                # Case 1: given_name + family_name + email -> JIT provision + cache hit on 2nd call
                sub1 = f"oidc-sub-{uuid4().hex[:8]}"
                tok1 = _sign_oidc(
                    {
                        "sub": sub1,
                        "email": f"{sub1}@corp.io",
                        "given_name": "Alan",
                        "family_name": "Turing",
                        "iss": authority,
                        "aud": "modular-monolith-web",
                        "exp": exp,
                    }
                )
                r1 = client.get("/api/users/me", headers={"Authorization": f"Bearer {tok1}"})
                self.assertEqual(200, r1.status_code)
                self.assertEqual("Alan", r1.json()["firstName"])
                r1_cached = client.get("/api/users/me", headers={"Authorization": f"Bearer {tok1}"})
                self.assertEqual(200, r1_cached.status_code)

                # Case 2: full name split ("Grace Hopper")
                sub2 = f"oidc-sub-{uuid4().hex[:8]}"
                tok2 = _sign_oidc(
                    {
                        "sub": sub2,
                        "preferred_username": f"{sub2}@corp.io",
                        "name": "Grace Hopper",
                        "iss": authority,
                        "aud": "modular-monolith-web",
                        "exp": exp,
                    }
                )
                r2 = client.get("/api/users/me", headers={"Authorization": f"Bearer {tok2}"})
                self.assertEqual(200, r2.status_code)
                self.assertEqual("Grace", r2.json()["firstName"])
                self.assertEqual("Hopper", r2.json()["lastName"])

                sub3 = f"oidc-sub-{uuid4().hex[:8]}"
                no_email = _sign_oidc({"sub": sub3, "iss": authority, "aud": "modular-monolith-web", "exp": exp})
                profile = client.get("/api/users/me", headers={"Authorization": f"Bearer {no_email}"})
                self.assertEqual(200, profile.status_code)
                digest = hashlib.sha256((authority + "\0" + sub3).encode()).hexdigest()
                self.assertEqual(f"{digest}@external.idp.local", profile.json()["email"])

                # An object ID cannot substitute for the issuer-assigned OIDC subject.
                tok3 = _sign_oidc({"oid": sub3, "iss": authority, "aud": "modular-monolith-web", "exp": exp})
                r3 = client.get("/api/users/me", headers={"Authorization": f"Bearer {tok3}"})
                self.assertEqual(401, r3.status_code)
        finally:
            srv.shutdown()
            srv.server_close()


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class OutboxWorkersTests(unittest.IsolatedAsyncioTestCase):
    """Several outbox workers on one module. The rows live in a schema of their own (a copy of the users
    outbox tables), so the workers under test claim nothing another test left behind. It has no inbox
    tables, so retention is off."""

    SCHEMA = "outbox_workers_test"

    async def asyncSetUp(self) -> None:
        from modular_monolith.common.database import ModuleDatabase, create_async_pool
        from modular_monolith.modules.users.database.migrations import apply_users_migrations

        self.pool = create_async_pool(TEST_DB_URL, 16)
        await self.pool.open(wait=True)
        self.addAsyncCleanup(self.pool.close)
        await apply_users_migrations(self.pool)
        async with self.pool.connection() as conn:
            await conn.execute(f"DROP SCHEMA IF EXISTS {self.SCHEMA} CASCADE")
            await conn.execute(f"CREATE SCHEMA {self.SCHEMA}")
            for table in ("outbox_messages", "outbox_message_consumers"):
                await conn.execute(f"CREATE TABLE {self.SCHEMA}.{table} (LIKE users.{table} INCLUDING ALL)")
        self.addAsyncCleanup(self._drop_schema)
        self.db = ModuleDatabase(self.pool, "OutboxWorkersTest", self.SCHEMA, "OutboxWorkersTestDbContext")

    async def _drop_schema(self) -> None:
        async with self.pool.connection() as conn:
            await conn.execute(f"DROP SCHEMA IF EXISTS {self.SCHEMA} CASCADE")

    async def _stage(self, events: list[Any]) -> None:
        """Inserts the events as outbox rows, one millisecond apart in list order."""
        from modular_monolith.common.database import outbox_wire_name
        from modular_monolith.common.serialization import encode

        async with self.pool.connection() as conn, conn.cursor() as cur:
            await cur.executemany(
                f"INSERT INTO {self.SCHEMA}.outbox_messages (id, type, content, occurred_on_utc) "
                "VALUES (%s, %s, %s::jsonb, '2000-01-01'::timestamptz + make_interval(secs => %s))",
                [
                    (ev.id, outbox_wire_name(type(ev)), json.dumps(encode(ev)), index / 1000)
                    for index, ev in enumerate(events)
                ],
            )

    async def _bookkeeping(self) -> dict[str, Any]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                f"SELECT COUNT(*) FILTER (WHERE processed_on_utc IS NOT NULL) AS processed, "
                f"COALESCE(SUM(attempt_count), 0) AS attempts, "
                f"(SELECT COUNT(*) FROM {self.SCHEMA}.outbox_message_consumers) AS receipts "
                f"FROM {self.SCHEMA}.outbox_messages"
            )
            return dict(await cur.fetchone())

    async def _until_processed(self, count: int) -> None:
        async with asyncio.timeout(30):
            while (await self._bookkeeping())["processed"] < count:
                await asyncio.sleep(0.01)

    async def test_several_workers_dispatch_every_message_exactly_once_and_in_parallel(self) -> None:
        from modular_monolith.common.domain import DomainEvent
        from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor

        @dataclass(frozen=True)
        class _StepDomainEvent(DomainEvent):
            sequence: int = 0

        total, workers = 200, 4
        handled: dict[int, int] = {}
        overlapped = asyncio.Event()
        in_flight = peak = 0

        async def _handler(ev: _StepDomainEvent) -> None:
            nonlocal in_flight, peak
            in_flight += 1
            peak = max(peak, in_flight)
            try:
                if in_flight >= 2:
                    overlapped.set()
                # No dispatch finishes before two of them are in flight together.
                await asyncio.wait_for(overlapped.wait(), 20)
                handled[ev.sequence] = handled.get(ev.sequence, 0) + 1
            finally:
                in_flight -= 1

        self.db.on(_StepDomainEvent, "Step", _handler)
        await self._stage([_StepDomainEvent(sequence=index) for index in range(total)])
        outbox = OutboxProcessor(self.db, OutboxOptions(3, 0, retention_days=0, workers=workers))
        await outbox.start()
        await outbox.start()  # idempotent start
        try:
            await self._until_processed(total)
        finally:
            await outbox.stop()

        self.assertEqual({index: 1 for index in range(total)}, handled)
        self.assertEqual({"processed": total, "attempts": 0, "receipts": total}, await self._bookkeeping())
        self.assertGreaterEqual(peak, 2)
        self.assertLessEqual(peak, workers)
        self.assertFalse(outbox.is_busy)

    async def test_one_worker_and_one_consumer_handle_events_in_outbox_order(self) -> None:
        from modular_monolith.common.domain import DomainEvent
        from modular_monolith.common.event_bus import EventBusConfig, EventBusOptions, create_event_bus
        from modular_monolith.common.event_bus.events import IntegrationEvent
        from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor

        @dataclass(frozen=True)
        class _StepDomainEvent(DomainEvent):
            sequence: int = 0

        @dataclass(frozen=True)
        class _StepIntegrationEvent(IntegrationEvent):
            sequence: int

        total = 60  # more than two batches
        runtime = create_event_bus(
            EventBusConfig(options=EventBusOptions(channel_capacity=16, consumer_concurrency=1))
        )
        handled: list[int] = []
        in_flight = peak = 0

        async def _publish(ev: _StepDomainEvent) -> None:
            await runtime.bus.publish(_StepIntegrationEvent(ev.id, ev.occurred_on_utc, ev.sequence))

        async def _subscriber(ev: _StepIntegrationEvent) -> None:
            nonlocal in_flight, peak
            in_flight += 1
            peak = max(peak, in_flight)
            # A real handler waits for PostgreSQL here, which is where another delivery could overtake it.
            async with self.pool.connection() as conn:
                await conn.execute("SELECT 1")
            handled.append(ev.sequence)
            in_flight -= 1

        self.db.on(_StepDomainEvent, "Publish", _publish)
        runtime.subscriptions.subscribe(_StepIntegrationEvent, "outbox-workers-test.step", "StepHandler", _subscriber)
        await runtime.bus.start()
        self.addAsyncCleanup(runtime.bus.stop)
        await self._stage([_StepDomainEvent(sequence=index) for index in range(total)])
        outbox = OutboxProcessor(self.db, OutboxOptions(3, 0, retention_days=0, workers=1))
        await outbox.start()
        try:
            await self._until_processed(total)
        finally:
            await outbox.stop()

        self.assertEqual(list(range(total)), handled)
        self.assertEqual(1, peak)
        self.assertEqual({"processed": total, "attempts": 0, "receipts": total}, await self._bookkeeping())


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class OrderSagaOutOfOrderTests(unittest.IsolatedAsyncioTestCase):
    """The Orders saga handlers against PostgreSQL, fed shipment events in an order the saga never raised them in."""

    async def asyncSetUp(self) -> None:
        from modular_monolith.common.database import create_async_pool
        from modular_monolith.modules.orders.database.migrations import apply_orders_migrations
        from modular_monolith.modules.orders.database.orders_db import OrdersDb

        self.pool = create_async_pool(TEST_DB_URL, 2)
        await self.pool.open(wait=True)
        self.addAsyncCleanup(self.pool.close)
        await apply_orders_migrations(self.pool)
        self.db = OrdersDb(self.pool)

    async def _place_order(self) -> UUID:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.modules.orders.domain import Order, OrderLineSnapshot

        order = Order.create(
            customer_id=uuid4(),
            customer_name="Ada Lovelace",
            customer_email="ada@example.com",
            shipping_street="1 Main",
            shipping_city="London",
            shipping_country="UK",
            shipping_postal_code="N1",
            currency="GBP",
            line_snapshots=[OrderLineSnapshot(uuid4(), "SKU-1", "Item", 1, Decimal("50"))],
            utc_now=utc_now(),
        ).value
        # No order-placed outbox row: the other modules must not start a saga for this order.
        order.clear_domain_events()
        async with self.db.transaction_scope():
            self.db.insert_order(order)
            await self.db.save_changes()
        return order.id

    async def _row(self, order_id: UUID) -> dict[str, Any]:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT status, carrier, tracking_code, fulfilment_started_at_utc, updated_at_utc "
                "FROM orders.orders WHERE id = %s",
                (order_id,),
            )
            return dict(await cur.fetchone())

    async def test_dispatched_after_delivered_persists_carrier_and_tracking_code(self) -> None:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.inventory.contracts import OrderStockReservedIntegrationEvent
        from modular_monolith.modules.orders.features.confirm_order_stock import (
            ConfirmOrderStockCommandHandler,
            OrderStockReservedIntegrationEventHandler,
        )
        from modular_monolith.modules.orders.features.mark_order_delivered import (
            MarkOrderDeliveredCommandHandler,
            ShipmentDeliveredIntegrationEventHandler,
        )
        from modular_monolith.modules.orders.features.mark_order_fulfilment_started import (
            MarkOrderFulfilmentStartedCommandHandler,
            ShipmentFulfilmentStartedIntegrationEventHandler,
        )
        from modular_monolith.modules.orders.features.mark_order_shipped import (
            MarkOrderShippedCommandHandler,
            ShipmentDispatchedIntegrationEventHandler,
        )
        from modular_monolith.modules.shipments.contracts import (
            ShipmentDeliveredIntegrationEvent,
            ShipmentDispatchedIntegrationEvent,
            ShipmentFulfilmentStartedIntegrationEvent,
        )

        fulfilment_started = ShipmentFulfilmentStartedIntegrationEventHandler(
            MarkOrderFulfilmentStartedCommandHandler(system_clock, self.db)
        )
        delivered = ShipmentDeliveredIntegrationEventHandler(MarkOrderDeliveredCommandHandler(system_clock, self.db))
        dispatched = ShipmentDispatchedIntegrationEventHandler(MarkOrderShippedCommandHandler(system_clock, self.db))
        stock_reserved = OrderStockReservedIntegrationEventHandler(
            ConfirmOrderStockCommandHandler(system_clock, self.db)
        )
        order_id = await self._place_order()
        shipment_id = uuid4()

        async def _handle(handler: Any, event: Any) -> dict[str, Any]:
            async with self.db.transaction_scope():
                await handler.handle(event)
            return await self._row(order_id)

        # Every shipment event overtakes order-stock-reserved, and delivered overtakes dispatched.
        after_start = await _handle(
            fulfilment_started,
            ShipmentFulfilmentStartedIntegrationEvent(uuid4(), utc_now(), shipment_id, "SHP-1", order_id),
        )
        self.assertEqual("PendingStock", after_start["status"])
        self.assertIsNotNone(after_start["fulfilment_started_at_utc"])
        self.assertEqual(after_start["fulfilment_started_at_utc"], after_start["updated_at_utc"])

        after_delivery = await _handle(
            delivered,
            ShipmentDeliveredIntegrationEvent(uuid4(), utc_now(), shipment_id, "SHP-1", order_id, utc_now()),
        )
        self.assertEqual(
            ("Delivered", None, None),
            (after_delivery["status"], after_delivery["carrier"], after_delivery["tracking_code"]),
        )
        self.assertGreater(after_delivery["updated_at_utc"], after_start["updated_at_utc"])

        after_dispatch = await _handle(
            dispatched,
            ShipmentDispatchedIntegrationEvent(
                uuid4(), utc_now(), shipment_id, "SHP-1", order_id, "DHL Express", "TRK-LATE"
            ),
        )
        self.assertEqual(
            ("Delivered", "DHL Express", "TRK-LATE", after_start["fulfilment_started_at_utc"]),
            (
                after_dispatch["status"],
                after_dispatch["carrier"],
                after_dispatch["tracking_code"],
                after_dispatch["fulfilment_started_at_utc"],
            ),
        )
        self.assertGreater(after_dispatch["updated_at_utc"], after_delivery["updated_at_utc"])

        # A redelivered dispatch with other values and the late order-stock-reserved change nothing.
        await _handle(
            dispatched,
            ShipmentDispatchedIntegrationEvent(uuid4(), utc_now(), shipment_id, "SHP-1", order_id, "UPS", "TRK-OTHER"),
        )
        final = await _handle(
            stock_reserved,
            OrderStockReservedIntegrationEvent(
                uuid4(), utc_now(), order_id, "ORD-1", "Ada", "1 Main", "London", "UK", "N1", ()
            ),
        )
        self.assertEqual(after_dispatch, final)


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class InventoryDiscontinuedOutOfOrderTests(unittest.IsolatedAsyncioTestCase):
    """The Inventory handlers of `product-published` and `product-discontinued` against PostgreSQL, in both orders."""

    async def asyncSetUp(self) -> None:
        from modular_monolith.common.database import create_async_pool
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.inventory.database.inventory_db import InventoryDb
        from modular_monolith.modules.inventory.database.migrations import apply_inventory_migrations
        from modular_monolith.modules.inventory.features.demo_opening_stock import DemoOpeningStock
        from modular_monolith.modules.inventory.features.mark_stock_discontinued import (
            MarkStockDiscontinuedCommandHandler,
            ProductDiscontinuedIntegrationEventHandler,
        )
        from modular_monolith.modules.inventory.features.provision_stock_item import (
            ProductPublishedIntegrationEventHandler,
            ProvisionStockItemCommandHandler,
        )

        self.pool = create_async_pool(TEST_DB_URL, 4)
        await self.pool.open(wait=True)
        self.addAsyncCleanup(self.pool.close)
        await apply_inventory_migrations(self.pool)
        self.db = InventoryDb(self.pool)
        self.provision = ProvisionStockItemCommandHandler(system_clock, self.db)
        self.published = ProductPublishedIntegrationEventHandler(self.provision, DemoOpeningStock())
        self.discontinued = ProductDiscontinuedIntegrationEventHandler(
            MarkStockDiscontinuedCommandHandler(system_clock, self.db)
        )

    @staticmethod
    def _sku(product_id: UUID) -> str:
        return f"OOO-{product_id.hex[:12].upper()}"

    async def _publish_with_opening_stock(self, product_id: UUID) -> None:
        from modular_monolith.modules.inventory.features.provision_stock_item import ProvisionStockItemCommand

        async with self.db.transaction_scope():
            res = await self.provision.handle(
                ProvisionStockItemCommand(product_id, self._sku(product_id), " Rack unit ", 7, 2)
            )
        self.assertTrue(res.is_success)

    async def _publish(self, product_id: UUID) -> None:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.modules.catalog.contracts import ProductPublishedIntegrationEvent

        async with self.db.transaction_scope():
            await self.published.handle(
                ProductPublishedIntegrationEvent(
                    uuid4(), utc_now(), product_id, self._sku(product_id), "Rack unit", Decimal("10"), "USD"
                )
            )

    async def _discontinue(self, product_id: UUID) -> None:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.modules.catalog.contracts import ProductDiscontinuedIntegrationEvent

        async with self.db.transaction_scope():
            await self.discontinued.handle(
                ProductDiscontinuedIntegrationEvent(uuid4(), utc_now(), product_id, self._sku(product_id))
            )

    async def _state(self, product_id: UUID) -> dict[str, Any]:
        """The product's stock items and movements without their ids and timestamps, and its tombstones."""
        async with self.pool.connection() as conn:
            items = await (
                await conn.execute(
                    "SELECT product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued "
                    "FROM inventory.stock_items WHERE product_id = %s",
                    (product_id,),
                )
            ).fetchall()
            movements = await (
                await conn.execute(
                    "SELECT movement_type, quantity_delta, reference FROM inventory.stock_movements "
                    "WHERE product_id = %s ORDER BY occurred_at_utc",
                    (product_id,),
                )
            ).fetchall()
            tombstones = await (
                await conn.execute(
                    "SELECT COUNT(*) AS n FROM inventory.discontinued_products WHERE product_id = %s", (product_id,)
                )
            ).fetchone()
        return {
            "items": [tuple(row.values()) for row in items],
            "movements": [tuple(row.values()) for row in movements],
            "tombstones": tombstones["n"],
        }

    async def test_published_then_discontinued_flags_the_stock_item(self) -> None:
        product_id = uuid4()
        await self._publish_with_opening_stock(product_id)
        self.assertEqual([("Rack unit", 7, 0, 2, False)], (await self._state(product_id))["items"])

        await self._discontinue(product_id)

        self.assertEqual(
            {
                "items": [("Rack unit", 7, 0, 2, True)],
                "movements": [("InitialStock", 7, "Opening stock")],
                "tombstones": 1,
            },
            await self._state(product_id),
        )

    async def test_discontinued_before_published_ends_like_the_in_order_sequence(self) -> None:
        in_order, swapped = uuid4(), uuid4()
        await self._publish_with_opening_stock(in_order)
        await self._discontinue(in_order)
        expected = await self._state(in_order)

        await self._discontinue(swapped)
        self.assertEqual({"items": [], "movements": [], "tombstones": 1}, await self._state(swapped))
        await self._publish_with_opening_stock(swapped)

        self.assertEqual(expected, await self._state(swapped))
        self.assertEqual([("Rack unit", 7, 0, 2, True)], expected["items"])
        self.assertEqual([("InitialStock", 7, "Opening stock")], expected["movements"])

        # The same through the published event handler: no opening stock, so no movement either.
        empty = uuid4()
        await self._discontinue(empty)
        await self._publish(empty)
        self.assertEqual(
            {"items": [("Rack unit", 0, 0, 0, True)], "movements": [], "tombstones": 1}, await self._state(empty)
        )

    async def test_redelivered_events_leave_one_discontinued_stock_item(self) -> None:
        product_id = uuid4()
        await self._discontinue(product_id)
        await self._discontinue(product_id)
        await self._publish_with_opening_stock(product_id)
        once = await self._state(product_id)

        await self._publish_with_opening_stock(product_id)
        await self._discontinue(product_id)

        self.assertEqual(once, await self._state(product_id))
        self.assertEqual(
            {
                "items": [("Rack unit", 7, 0, 2, True)],
                "movements": [("InitialStock", 7, "Opening stock")],
                "tombstones": 1,
            },
            once,
        )

    async def test_published_waits_for_a_discontinued_that_has_not_committed_yet(self) -> None:
        product_id = uuid4()
        discontinued = asyncio.Event()

        async def _publish_once_discontinued() -> None:
            await discontinued.wait()
            await self._publish_with_opening_stock(product_id)

        publish = asyncio.create_task(_publish_once_discontinued())
        async with self.db.transaction_scope():
            await self._discontinue(product_id)
            discontinued.set()
            # The tombstone is not committed yet; the published handler has to wait for the product lock.
            async with self.pool.connection() as observer:
                while True:
                    cur = await observer.execute(
                        "SELECT COUNT(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid "
                        "WHERE l.locktype = 'advisory' AND NOT l.granted AND a.query LIKE %s",
                        ("%pg_advisory_xact_lock%",),
                    )
                    if (await cur.fetchone())["n"] > 0:
                        break
                    self.assertFalse(publish.done(), "The published handler did not wait for the product lock.")
                    await asyncio.sleep(0.01)
            self.assertEqual([], (await self._state(product_id))["items"])

        await publish
        self.assertEqual(
            {
                "items": [("Rack unit", 7, 0, 2, True)],
                "movements": [("InitialStock", 7, "Opening stock")],
                "tombstones": 1,
            },
            await self._state(product_id),
        )


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class CustomerProjectionOutOfOrderTests(unittest.IsolatedAsyncioTestCase):
    """The Orders handlers of `user-registered` and `user-profile-updated` against PostgreSQL, fed the events
    of one user in every order. The event timestamps are set by the test, never read from the clock."""

    T1 = datetime(2026, 3, 1, 9, 0, 0, tzinfo=UTC)
    T2 = T1 + timedelta(seconds=1)
    T3 = T1 + timedelta(seconds=2)

    async def asyncSetUp(self) -> None:
        from modular_monolith.common.database import create_async_pool
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.orders.database.migrations import apply_orders_migrations
        from modular_monolith.modules.orders.database.orders_db import OrdersDb
        from modular_monolith.modules.orders.features.update_customer_profile import (
            UserProfileUpdatedIntegrationEventHandler,
        )
        from modular_monolith.modules.orders.features.upsert_customer import (
            UpsertCustomerCommandHandler,
            UserRegisteredIntegrationEventHandler,
        )

        self.pool = create_async_pool(TEST_DB_URL, 2)
        await self.pool.open(wait=True)
        self.addAsyncCleanup(self.pool.close)
        await apply_orders_migrations(self.pool)
        self.db = OrdersDb(self.pool)
        upsert = UpsertCustomerCommandHandler(system_clock, self.db)
        self.registered_handler = UserRegisteredIntegrationEventHandler(upsert)
        self.updated_handler = UserProfileUpdatedIntegrationEventHandler(upsert)
        self.user_id = uuid4()
        self.email = f"{self.user_id.hex}@example.com"

    def _registered(self, at: datetime, first_name: str, last_name: str) -> Any:
        from modular_monolith.modules.users.contracts import UserRegisteredIntegrationEvent

        return UserRegisteredIntegrationEvent(uuid4(), at, self.user_id, self.email, first_name, last_name)

    def _updated(self, at: datetime, first_name: str, last_name: str) -> Any:
        from modular_monolith.modules.users.contracts import UserProfileUpdatedIntegrationEvent

        return UserProfileUpdatedIntegrationEvent(uuid4(), at, self.user_id, self.email, first_name, last_name)

    async def _row(self) -> tuple[Any, ...] | None:
        async with self.pool.connection() as conn:
            cur = await conn.execute(
                "SELECT email, first_name, last_name, profile_updated_at_utc, created_at_utc "
                "FROM orders.customers WHERE id = %s",
                (self.user_id,),
            )
            row = await cur.fetchone()
        return tuple(row.values()) if row is not None else None

    async def _handle(self, event: Any) -> tuple[Any, ...] | None:
        """Handles the event in its own transaction and returns the customer row without `created_at_utc`."""
        from modular_monolith.modules.users.contracts import UserRegisteredIntegrationEvent

        handler = self.registered_handler if isinstance(event, UserRegisteredIntegrationEvent) else self.updated_handler
        async with self.db.transaction_scope():
            await handler.handle(event)
        row = await self._row()
        return row[:4] if row is not None else None

    async def test_registered_then_profile_updated_holds_the_updated_name(self) -> None:
        self.assertEqual(
            (self.email, "Ada", "Byron", self.T1), await self._handle(self._registered(self.T1, "Ada", "Byron"))
        )
        self.assertEqual(
            (self.email, "Ada", "Lovelace", self.T2), await self._handle(self._updated(self.T2, " Ada ", " Lovelace "))
        )

    async def test_profile_updated_before_registered_keeps_the_updated_name(self) -> None:
        self.assertIsNone(await self._row())
        update = self._updated(self.T2, " Ada ", " Lovelace ")
        update = dataclasses.replace(update, email=f"  {self.email.upper()} ")

        # No customer row yet: the update creates it from the event, normalised like a registration.
        self.assertEqual((self.email, "Ada", "Lovelace", self.T2), await self._handle(update))
        self.assertEqual(
            (self.email, "Ada", "Lovelace", self.T2), await self._handle(self._registered(self.T1, "Ada", "Byron"))
        )

    async def test_older_profile_update_does_not_replace_a_newer_one(self) -> None:
        await self._handle(self._registered(self.T1, "Ada", "Byron"))
        self.assertEqual(
            (self.email, "Ada", "King", self.T3), await self._handle(self._updated(self.T3, "Ada", "King"))
        )
        self.assertEqual(
            (self.email, "Ada", "King", self.T3), await self._handle(self._updated(self.T2, "Ada", "Lovelace"))
        )

    async def test_registered_replaces_the_fallback_row_of_order_placement(self) -> None:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.catalog.contracts import ProductSnapshot
        from modular_monolith.modules.orders.domain import Customer, OrderPlacedDomainEvent
        from modular_monolith.modules.orders.features.place_order import (
            PlaceOrderCommand,
            PlaceOrderCommandHandler,
            PlaceOrderLineRequest,
        )

        class _OneProductCatalog:
            async def get_active_products_by_ids(self, product_ids: Any) -> dict[UUID, ProductSnapshot]:
                return {pid: ProductSnapshot(pid, "SKU-1", "Item", Decimal("50"), "USD", 100) for pid in product_ids}

        async def _published(_event: Any) -> None:
            return None

        self.db.on(OrderPlacedDomainEvent, "Test", _published)
        place = PlaceOrderCommandHandler(_OneProductCatalog(), system_clock, self.db)
        async with self.db.transaction_scope() as scope:
            placed = await place.handle(
                PlaceOrderCommand(
                    customer_id=self.user_id,
                    fallback_email=self.email,
                    recipient_name="A. Recipient",
                    shipping_street="1 Main",
                    shipping_city="London",
                    shipping_country="UK",
                    shipping_postal_code="N1",
                    items=(PlaceOrderLineRequest(uuid4(), 1),),
                )
            )
            self.assertTrue(placed.is_success)
            # No order-placed outbox row: the other modules must not start a saga for this order.
            await scope.conn.execute(
                "DELETE FROM orders.outbox_messages WHERE content->>'orderId' = %s", (str(placed.value),)
            )
        fallback = await self._row()
        assert fallback is not None
        self.assertEqual((self.email, "A. Recipient", "", None), fallback[:4])

        # Older than the fallback row itself, and still it replaces the placeholder name.
        registered = await self._handle(self._registered(self.T1, "Ada", "Byron"))
        self.assertEqual((self.email, "Ada", "Byron", self.T1), registered)
        after = await self._row()
        assert after is not None
        self.assertEqual(fallback[4], after[4], "created_at_utc is kept")

        # A placement that read no customer just before the registration committed inserts its fallback late.
        async with self.db.transaction_scope():
            self.db.insert_fallback_customer(Customer.create(self.user_id, "other@example.com", "Late", "", utc_now()))
            await self.db.save_changes()
        self.assertEqual(after, await self._row())

    async def test_the_same_event_handled_twice_changes_nothing(self) -> None:
        registered = self._registered(self.T1, "Ada", "Byron")
        first = await self._handle(registered)
        created = await self._row()
        self.assertEqual(first, await self._handle(registered))
        self.assertEqual(created, await self._row())

        updated = self._updated(self.T2, "Ada", "Lovelace")
        first = await self._handle(updated)
        self.assertEqual((self.email, "Ada", "Lovelace", self.T2), first)
        self.assertEqual(first, await self._handle(updated))
        # Redelivered after the newer event: still the newer profile.
        self.assertEqual(first, await self._handle(registered))


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class UserProfileUpdateLockTests(unittest.IsolatedAsyncioTestCase):
    async def test_profile_update_stamps_its_event_while_it_holds_the_user_row_lock(self) -> None:
        from modular_monolith.common.database import create_async_pool
        from modular_monolith.common.domain import utc_now
        from modular_monolith.modules.users.database.migrations import apply_users_migrations
        from modular_monolith.modules.users.database.users_db import UsersDb
        from modular_monolith.modules.users.domain import UserProfileUpdatedDomainEvent
        from modular_monolith.modules.users.features.update_user_profile import (
            UpdateUserProfileCommand,
            UpdateUserProfileCommandHandler,
        )

        pool = create_async_pool(TEST_DB_URL, 4)
        await pool.open(wait=True)
        self.addAsyncCleanup(pool.close)
        await apply_users_migrations(pool)
        db = UsersDb(pool)

        async def _published(_event: Any) -> None:
            return None

        db.on(UserProfileUpdatedDomainEvent, "Test", _published)
        user_id = uuid4()
        email = f"{user_id.hex}@example.com"
        async with pool.connection() as conn:
            await conn.execute(
                "INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, "
                "created_at_utc) VALUES (%s, %s, 'Ada', 'Byron', NULL, %s, TRUE, now())",
                (user_id, email, str(user_id)),
            )
        self.addAsyncCleanup(self._delete_user, pool, user_id)

        class _Rollback(Exception):
            pass

        stamped: list[tuple[str, datetime]] = []

        async def _update_profile() -> None:
            # Rolled back after reading its outbox row, so no event of this test is ever dispatched.
            async with db.transaction_scope() as scope:
                res = await UpdateUserProfileCommandHandler(db).handle(
                    UpdateUserProfileCommand(user_id, "Ada", "Lovelace")
                )
                self.assertTrue(res.is_success)
                cur = await scope.conn.execute(
                    "SELECT content->>'email' AS email, occurred_on_utc FROM users.outbox_messages "
                    "WHERE type = 'UserProfileUpdatedDomainEvent.v1' AND content->>'userId' = %s",
                    (str(user_id),),
                )
                stamped.extend(tuple(row.values()) for row in await cur.fetchall())
                raise _Rollback

        # Another transaction holds the user's row, as a concurrent profile update would.
        async with pool.connection() as holder, holder.transaction():
            await holder.execute("SELECT id FROM users.users WHERE id = %s FOR UPDATE", (user_id,))
            update = asyncio.create_task(_update_profile())
            async with pool.connection() as observer:
                while True:
                    cur = await observer.execute(
                        "SELECT COUNT(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid "
                        "WHERE NOT l.granted AND a.query LIKE %s",
                        ("%users.users%",),
                    )
                    if (await cur.fetchone())["n"] > 0:
                        break
                    self.assertFalse(update.done(), "The profile update did not wait for the user's row lock.")
                    await asyncio.sleep(0.01)
            released_at = utc_now()

        with self.assertRaises(_Rollback):
            await update
        self.assertEqual(1, len(stamped))
        self.assertEqual(email, stamped[0][0])
        self.assertGreaterEqual(stamped[0][1], released_at)

    @staticmethod
    async def _delete_user(pool: Any, user_id: UUID) -> None:
        async with pool.connection() as conn:
            await conn.execute("DELETE FROM users.users WHERE id = %s", (user_id,))


async def _wait_until_blocked_on(test: unittest.TestCase, pool: Any, table: str, task: asyncio.Task[Any]) -> None:
    """Returns once a statement touching `table` waits for a lock, failing if `task` finished first."""
    async with pool.connection() as observer:
        while True:
            cur = await observer.execute(
                "SELECT COUNT(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid "
                "WHERE NOT l.granted AND a.query LIKE %s",
                (f"%{table}%",),
            )
            if (await cur.fetchone())["n"] > 0:
                return
            test.assertFalse(task.done(), f"The command did not wait for the {table} row lock.")
            await asyncio.sleep(0.01)


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class CommandRowLockAndUniqueRaceTests(unittest.IsolatedAsyncioTestCase):
    """Commands that read an aggregate, change it and write it back hold its row lock; check-then-insert races
    end in the conflict error, not a 500."""

    async def asyncSetUp(self) -> None:
        from modular_monolith.common.database import create_async_pool
        from modular_monolith.modules.catalog.database.migrations import apply_catalog_migrations
        from modular_monolith.modules.users.database.migrations import apply_users_migrations

        self.pool = create_async_pool(TEST_DB_URL, 6)
        await self.pool.open(wait=True)
        self.addAsyncCleanup(self.pool.close)
        await apply_users_migrations(self.pool)
        await apply_catalog_migrations(self.pool)

    async def _product(self, status: str = "Active") -> tuple[UUID, UUID]:
        category_id, product_id = uuid4(), uuid4()
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO catalog.categories (id, slug, name, description, created_at_utc) "
                "VALUES (%s, %s, 'Locks', '', now())",
                (category_id, f"locks-{category_id.hex}"),
            )
            await conn.execute(
                "INSERT INTO catalog.products (id, category_id, sku, name, description, unit_price, currency, "
                "weight_grams, status, created_at_utc, updated_at_utc) "
                "VALUES (%s, %s, %s, 'Lock', '', 10.00, 'USD', 100, %s, now(), now())",
                (product_id, category_id, f"LOCK-{product_id.hex[:12].upper()}", status),
            )
        return category_id, product_id

    async def _user(self, identity_id: str | None = None) -> tuple[UUID, str]:
        user_id = uuid4()
        email = f"{user_id.hex}@example.com"
        async with self.pool.connection() as conn:
            await conn.execute(
                "INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, "
                "created_at_utc) VALUES (%s, %s, 'Ada', 'Byron', NULL, %s, TRUE, now())",
                (user_id, email, identity_id or str(user_id)),
            )
            await conn.execute("INSERT INTO users.user_roles (user_id, role_name) VALUES (%s, 'Customer')", (user_id,))
        return user_id, email

    async def test_price_update_waiting_on_a_discontinue_does_not_write_the_product_back_as_active(self) -> None:
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
        from modular_monolith.modules.catalog.domain import ProductPriceUpdatedDomainEvent
        from modular_monolith.modules.catalog.features.update_product_price import (
            UpdateProductPriceCommand,
            UpdateProductPriceCommandHandler,
        )

        _, product_id = await self._product()
        db = CatalogDb(self.pool)

        async def _published(_event: Any) -> None:
            return None

        db.on(ProductPriceUpdatedDomainEvent, "Test", _published)
        update_price = db.transactional(UpdateProductPriceCommandHandler(system_clock, db).handle)

        # A discontinue holds the product's row while the price update starts.
        async with self.pool.connection() as holder, holder.transaction():
            await holder.execute("SELECT id FROM catalog.products WHERE id = %s FOR UPDATE", (product_id,))
            update = asyncio.create_task(update_price(UpdateProductPriceCommand(product_id, Decimal("12.50"))))
            await _wait_until_blocked_on(self, self.pool, "catalog.products", update)
            await holder.execute("UPDATE catalog.products SET status = 'Discontinued' WHERE id = %s", (product_id,))

        res = await update
        self.assertEqual("Catalog.ProductDiscontinued", res.error.code)
        async with self.pool.connection() as conn:
            row = await (
                await conn.execute("SELECT status, unit_price FROM catalog.products WHERE id = %s", (product_id,))
            ).fetchone()
        self.assertEqual(("Discontinued", Decimal("10.00")), (row["status"], row["unit_price"]))

    async def test_role_change_waits_for_the_user_row_writes_only_roles_and_evicts_after_commit(self) -> None:
        from modular_monolith.common.auth import InMemoryCacheService
        from modular_monolith.modules.users.database.users_db import UsersDb
        from modular_monolith.modules.users.features.change_user_role import (
            ChangeUserRoleCommand,
            ChangeUserRoleCommandHandler,
        )

        user_id, _ = await self._user()
        pool = self.pool
        roles_seen_at_eviction: list[list[str]] = []

        class _Cache(InMemoryCacheService):
            async def remove(self, key: str) -> None:
                async with pool.connection() as conn:
                    cur = await conn.execute("SELECT role_name FROM users.user_roles WHERE user_id = %s", (user_id,))
                    roles_seen_at_eviction.append([r["role_name"] for r in await cur.fetchall()])
                await super().remove(key)

        handler = ChangeUserRoleCommandHandler(_Cache(), UsersDb(self.pool))

        # The user's own profile update holds the row and commits a new name while the role change waits.
        async with self.pool.connection() as holder, holder.transaction():
            await holder.execute("SELECT id FROM users.users WHERE id = %s FOR UPDATE", (user_id,))
            change = asyncio.create_task(handler.handle(ChangeUserRoleCommand(user_id, "WarehouseOperator")))
            await _wait_until_blocked_on(self, self.pool, "users.users", change)
            await holder.execute("UPDATE users.users SET first_name = 'Grace' WHERE id = %s", (user_id,))

        self.assertTrue((await change).is_success)
        async with self.pool.connection() as conn:
            name = await (await conn.execute("SELECT first_name FROM users.users WHERE id = %s", (user_id,))).fetchone()
        self.assertEqual("Grace", name["first_name"])
        self.assertEqual([["WarehouseOperator"]], roles_seen_at_eviction)
        self.assertTrue((await handler.handle(ChangeUserRoleCommand(uuid4(), "Admin"))).is_failure)

    async def test_registration_and_login_hash_with_no_pooled_connection_and_a_lost_email_race_is_a_conflict(
        self,
    ) -> None:
        from modular_monolith.common.auth import Argon2idPasswordHasher, Hs512JwtProvider
        from modular_monolith.common.database import PostgresQueryExecutor
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.users.database.users_db import UsersDb
        from modular_monolith.modules.users.domain import UserRegisteredDomainEvent
        from modular_monolith.modules.users.features.get_user_permissions import GetUserPermissionsQueryHandler
        from modular_monolith.modules.users.features.login_user import LoginUserCommand, LoginUserCommandHandler
        from modular_monolith.modules.users.features.register_user import (
            RegisterUserCommand,
            RegisterUserCommandHandler,
        )

        pool = self.pool
        connections_out_while_hashing: list[int] = []

        class _Hasher(Argon2idPasswordHasher):
            def _record(self) -> None:
                stats = pool.get_stats()
                connections_out_while_hashing.append(stats["pool_size"] - stats["pool_available"])

            def hash_password(self, password: str, salt: bytes | None = None) -> str:
                self._record()
                return super().hash_password(password, salt)

            def verify_password(self, password: str, password_hash: str) -> bool:
                self._record()
                return super().verify_password(password, password_hash)

        db = UsersDb(self.pool)

        async def _published(_event: Any) -> None:
            return None

        db.on(UserRegisteredDomainEvent, "Test", _published)
        register = RegisterUserCommandHandler(_Hasher(), system_clock, db)
        jwt = Hs512JwtProvider("iss", "aud", "x" * 64)
        login = LoginUserCommandHandler(_Hasher(), jwt, GetUserPermissionsQueryHandler(PostgresQueryExecutor(pool)), db)

        email = f"{uuid4().hex}@example.com"
        registered = await register.handle(RegisterUserCommand(email, "Demo!User123", "Ada", "Byron"))
        self.assertTrue(registered.is_success)
        self.assertTrue((await login.handle(LoginUserCommand(email, "Demo!User123"))).is_success)
        self.assertEqual([0, 0], connections_out_while_hashing)

        # A concurrent registration inserted the email after this one checked it.
        async def _not_taken(_email: str) -> bool:
            return False

        with patch.object(db, "user_exists_by_email", _not_taken):
            lost = await register.handle(RegisterUserCommand(email.upper(), "Demo!User123", "Ada", "Byron"))
        self.assertEqual("Users.EmailAlreadyInUse", lost.error.code)

    async def test_first_sign_ins_of_one_identity_racing_return_the_user_the_other_one_provisioned(self) -> None:
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.users.database.users_db import UsersDb
        from modular_monolith.modules.users.domain import UserRegisteredDomainEvent
        from modular_monolith.modules.users.features.provision_external_user import (
            ProvisionExternalUserCommand,
            ProvisionExternalUserCommandHandler,
        )

        identity = f"ext-{uuid4().hex}"
        user_id, email = await self._user(identity)
        _, other_email = await self._user()
        db = UsersDb(self.pool)

        async def _published(_event: Any) -> None:
            return None

        db.on(UserRegisteredDomainEvent, "Test", _published)
        provision = ProvisionExternalUserCommandHandler(system_clock, db)
        real_by_identity = db.get_user_by_identity_id
        lookups = 0

        async def _not_there_yet(identity_id: str) -> Any:
            # The first lookup ran before the other request committed; the re-read after the conflict sees it.
            nonlocal lookups
            lookups += 1
            return None if lookups == 1 else await real_by_identity(identity_id)

        async def _no_email(_email: str) -> Any:
            return None

        with (
            patch.object(db, "get_user_by_identity_id", _not_there_yet),
            patch.object(db, "get_user_by_email", _no_email),
        ):
            same = await provision.handle(ProvisionExternalUserCommand(identity, email, "Ada", "Byron"))
            lookups = 0
            taken = await provision.handle(ProvisionExternalUserCommand(f"ext-{uuid4().hex}", other_email, "A", "B"))
        self.assertEqual(user_id, same.value)
        self.assertEqual("Users.EmailAlreadyInUse", taken.error.code)

    async def test_category_and_product_created_by_a_concurrent_request_are_conflicts(self) -> None:
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.modules.catalog.database.catalog_db import CatalogDb
        from modular_monolith.modules.catalog.features.create_category import (
            CreateCategoryCommand,
            CreateCategoryCommandHandler,
        )
        from modular_monolith.modules.catalog.features.create_product import (
            CreateProductCommand,
            CreateProductCommandHandler,
        )

        category_id, product_id = await self._product(status="Draft")
        db = CatalogDb(self.pool)
        async with self.pool.connection() as conn:
            row = await (
                await conn.execute(
                    "SELECT c.slug, p.sku FROM catalog.products p JOIN catalog.categories c ON c.id = p.category_id "
                    "WHERE p.id = %s",
                    (product_id,),
                )
            ).fetchone()

        async def _free(_value: str) -> bool:
            return False

        with patch.object(db, "category_exists_by_slug", _free), patch.object(db, "product_exists_by_sku", _free):
            category = await CreateCategoryCommandHandler(system_clock, db).handle(
                CreateCategoryCommand(row["slug"], "Locks", "")
            )
            product = await CreateProductCommandHandler(system_clock, db).handle(
                CreateProductCommand(category_id, row["sku"], "Lock", "", Decimal("1"), "USD", 1, False)
            )
        self.assertEqual("Catalog.CategorySlugExists", category.error.code)
        self.assertEqual("Catalog.DuplicateSku", product.error.code)


@unittest.skipUnless(TEST_EVENT_BUS == "RabbitMq", "Set APP_TEST_EVENT_BUS=RabbitMq to run the broker tests.")
class RabbitMqConsumerConcurrencyTests(unittest.IsolatedAsyncioTestCase):
    async def test_one_queue_is_consumed_by_consumer_concurrency_deliveries_at_a_time(self) -> None:
        from modular_monolith.common.domain import utc_now
        from modular_monolith.common.event_bus import EventBusConfig, EventBusOptions, RabbitMqOptions, create_event_bus
        from modular_monolith.common.event_bus.events import IntegrationEvent

        @dataclass(frozen=True)
        class _StepIntegrationEvent(IntegrationEvent):
            sequence: int

        concurrency, total = 3, 9
        run = uuid4().hex[:8]
        subscription = f"rabbitmq-concurrency-test.{run}"
        runtime = create_event_bus(
            EventBusConfig(
                transport="RabbitMq",
                options=EventBusOptions(max_delivery_attempts=1, consumer_concurrency=concurrency),
                rabbitmq=RabbitMqOptions(connection_string=TEST_RABBITMQ_URL, exchange=f"concurrency-test-{run}"),
            )
        )
        # The barrier opens only for `concurrency` handlers that are inside the handler at the same time.
        together = asyncio.Barrier(concurrency)
        handled: list[int] = []
        all_handled = asyncio.Event()
        in_flight = peak = 0

        async def _handler(ev: _StepIntegrationEvent) -> None:
            nonlocal in_flight, peak
            in_flight += 1
            peak = max(peak, in_flight)
            try:
                await together.wait()
                handled.append(ev.sequence)
                if len(handled) == total:
                    all_handled.set()
            finally:
                in_flight -= 1

        runtime.subscriptions.subscribe(_StepIntegrationEvent, subscription, "StepHandler", _handler)
        await runtime.bus.start()
        try:
            # Concurrent publishers share the one confirm channel.
            await asyncio.wait_for(
                asyncio.gather(
                    *(runtime.bus.publish(_StepIntegrationEvent(uuid4(), utc_now(), index)) for index in range(total))
                ),
                15,
            )
            await asyncio.wait_for(all_handled.wait(), 15)
            self.assertEqual(list(range(total)), sorted(handled))
            # The prefetch count caps what the broker hands out, so never more than `concurrency` at once.
            self.assertEqual(concurrency, peak)
            self.assertTrue(await runtime.diagnostics.wait_for_idle(10))
            snap = await runtime.diagnostics.snapshot()
            self.assertEqual((total, total, 0), (snap.total_published, snap.total_delivered, snap.total_dead_lettered))
            self.assertEqual(0, snap.subscriptions[0].pending_messages)
        finally:
            await runtime.bus.stop()


@unittest.skipUnless(TEST_DB_URL, SKIP_REASON)
class InfrastructureAndHandlerEdgeCaseTests(unittest.IsolatedAsyncioTestCase):
    async def test_module_database_readiness_public_guard_and_edge_cases(self) -> None:
        from modular_monolith.api.main import _seed_demo_workspace
        from modular_monolith.common.auth import (
            Argon2idPasswordHasher,
            ExternalIdentityInfo,
            Hs512JwtProvider,
            InMemoryCacheService,
        )
        from modular_monolith.common.database import (
            ModuleDatabase,
            PostgresQueryExecutor,
            check_schemas_readiness,
            create_async_pool,
            verify_zero_public_schema_tables,
        )
        from modular_monolith.common.domain import DomainEvent, ErrorType, utc_now
        from modular_monolith.common.event_bus import EventBusConfig, EventBusOptions, RabbitMqOptions, create_event_bus
        from modular_monolith.common.inbox import idempotent
        from modular_monolith.common.kernel import system_clock
        from modular_monolith.common.outbox import OutboxOptions, OutboxProcessor
        from modular_monolith.common.serialization import encode
        from modular_monolith.common.web import FixedWindowRateLimiter
        from modular_monolith.modules.catalog import build_catalog_module
        from modular_monolith.modules.catalog.database.migrations import apply_catalog_migrations
        from modular_monolith.modules.inventory import build_inventory_module
        from modular_monolith.modules.inventory.database.migrations import apply_inventory_migrations
        from modular_monolith.modules.inventory.domain import StockItem
        from modular_monolith.modules.inventory.domain.reservations.order_stock_reserved_domain_event import (
            OrderStockReservedDomainEvent,
        )
        from modular_monolith.modules.inventory.features.commit_dispatched_stock import (
            CommitDispatchedStockCommand,
            CommitDispatchedStockCommandHandler,
        )
        from modular_monolith.modules.inventory.features.mark_stock_discontinued import (
            MarkStockDiscontinuedCommand,
            MarkStockDiscontinuedCommandHandler,
        )
        from modular_monolith.modules.inventory.features.provision_stock_item import (
            ProvisionStockItemCommand,
            ProvisionStockItemCommandHandler,
        )
        from modular_monolith.modules.inventory.features.release_order_stock import (
            ReleaseOrderStockCommand,
            ReleaseOrderStockCommandHandler,
        )
        from modular_monolith.modules.inventory.features.reserve_order_stock import (
            ReserveOrderStockCommand,
            ReserveOrderStockCommandHandler,
            ReserveOrderStockLine,
        )
        from modular_monolith.modules.orders import build_orders_module
        from modular_monolith.modules.orders.database.migrations import apply_orders_migrations
        from modular_monolith.modules.orders.domain.orders.order_cancelled_domain_event import (
            OrderCancelledDomainEvent,
        )
        from modular_monolith.modules.orders.features.confirm_order_stock import ConfirmOrderStockCommandHandler
        from modular_monolith.modules.orders.features.mark_order_delivered import MarkOrderDeliveredCommandHandler
        from modular_monolith.modules.orders.features.mark_order_shipped import MarkOrderShippedCommandHandler
        from modular_monolith.modules.orders.features.place_order import (
            PlaceOrderCommand,
            PlaceOrderCommandHandler,
            PlaceOrderLineRequest,
        )
        from modular_monolith.modules.orders.features.reject_order_stock import RejectOrderStockCommandHandler
        from modular_monolith.modules.orders.features.update_customer_profile import (
            UserProfileUpdatedIntegrationEventHandler,
        )
        from modular_monolith.modules.orders.features.upsert_customer import (
            UpsertCustomerCommand,
            UpsertCustomerCommandHandler,
        )
        from modular_monolith.modules.shipments import build_shipments_module
        from modular_monolith.modules.shipments.database.migrations import apply_shipments_migrations
        from modular_monolith.modules.shipments.domain import ShipmentItemInput
        from modular_monolith.modules.shipments.features.cancel_shipment_by_order import (
            CancelShipmentByOrderCommandHandler,
        )
        from modular_monolith.modules.shipments.features.create_shipment_for_order import (
            CreateShipmentForOrderCommand,
            CreateShipmentForOrderCommandHandler,
        )
        from modular_monolith.modules.users import build_users_module
        from modular_monolith.modules.users.contracts import UserProfileUpdatedIntegrationEvent
        from modular_monolith.modules.users.database.migrations import apply_users_migrations
        from modular_monolith.modules.users.domain import UserProfileUpdatedDomainEvent
        from modular_monolith.modules.users.features.get_user import GetUserQueryHandler
        from modular_monolith.modules.users.features.get_user_permissions import GetUserPermissionsQueryHandler
        from modular_monolith.modules.users.features.login_user import LoginUserCommand, LoginUserCommandHandler
        from modular_monolith.modules.users.features.provision_external_user import (
            ProvisionExternalUserCommand,
            ProvisionExternalUserCommandHandler,
        )
        from modular_monolith.modules.users.features.register_user import RegisterUserCommand

        @dataclass(frozen=True)
        class _UnregisteredEvent(DomainEvent):
            note: str = "x"

        cfg = _make_settings(seed_demo_data=False, apply_migrations=True)
        pool = create_async_pool(cfg.database_dsn)
        await pool.open(wait=True)
        try:
            await apply_users_migrations(pool)
            await apply_catalog_migrations(pool)
            await apply_inventory_migrations(pool)
            await apply_orders_migrations(pool)
            await apply_shipments_migrations(pool)
            await verify_zero_public_schema_tables(pool)

            # verify_zero_public_schema_tables detects leaked public table
            async with pool.connection() as conn, conn.cursor() as cur:
                await cur.execute("CREATE TABLE IF NOT EXISTS public._modular_monolith_leak_probe (id int)")
            try:
                with self.assertRaises(RuntimeError):
                    await verify_zero_public_schema_tables(pool)
            finally:
                async with pool.connection() as conn, conn.cursor() as cur:
                    await cur.execute("DROP TABLE IF EXISTS public._modular_monolith_leak_probe")

            # check_schemas_readiness missing schema + broken pool
            ok_miss, _ms, checks_miss = await check_schemas_readiness(pool, ("users", "does_not_exist_schema"))
            self.assertFalse(ok_miss)
            self.assertEqual("Unhealthy", checks_miss[1]["status"])

            class _BrokenPool:
                def connection(self) -> Any:
                    raise RuntimeError("pool offline")

            ok_err, _ms2, checks_err = await check_schemas_readiness(_BrokenPool(), ("users",))
            self.assertFalse(ok_err)
            self.assertIn("pool offline", str(checks_err[0]["error"]))

            qe = PostgresQueryExecutor(pool)
            self.assertIsNone(await qe.fetch_val("SELECT id FROM users.users WHERE id = %s", (uuid4(),)))

            clock = system_clock
            cache = InMemoryCacheService()
            jwt = Hs512JwtProvider(cfg.jwt_issuer, cfg.jwt_audience, cfg.jwt_secret_key, 60)
            runtime = create_event_bus(
                EventBusConfig(
                    transport=cfg.event_bus_transport,
                    options=EventBusOptions(channel_capacity=64, max_delivery_attempts=2, initial_retry_delay_ms=5),
                    rabbitmq=RabbitMqOptions(connection_string=cfg.rabbitmq_connection_string),
                )
            )
            bus, subs, diagnostics = runtime.bus, runtime.subscriptions, runtime.diagnostics
            outbox_options = OutboxOptions(max_attempts=2, retry_delay_seconds=0)
            limiter = FixedWindowRateLimiter(10000, 60)

            users_app = build_users_module(pool, qe, bus, cache, clock, cfg, jwt, outbox_options, limiter)
            catalog_app = build_catalog_module(pool, qe, bus, clock, outbox_options)
            inv_app = build_inventory_module(pool, qe, bus, subs, clock, outbox_options)
            orders_app = build_orders_module(pool, qe, catalog_app.public_api, bus, subs, clock, outbox_options)
            ship_app = build_shipments_module(pool, qe, bus, subs, clock, outbox_options)
            users_db, inv_db, orders_db, ship_db = users_app.db, inv_app.db, orders_app.db, ship_app.db

            await bus.start()
            self.addAsyncCleanup(bus.stop)

            # Seed workspace twice to cover idempotent early return; unknown roles are a programming error.
            await _seed_demo_workspace(users_app, catalog_app)
            await _seed_demo_workspace(users_app, catalog_app)
            with self.assertRaises(ValueError):
                await users_app.seed_user(
                    RegisterUserCommand(
                        email="nobody@example.com", password="Demo!User123", first_name="A", last_name="B"
                    ),
                    "NonExistentRole",
                )

            # ModuleDatabase require_scope outside transaction & nested transaction_scope
            with self.assertRaises(RuntimeError):
                users_db.require_scope()

            async with users_db.transaction_scope() as outer, users_db.transaction_scope() as inner:
                self.assertIs(outer, inner)

            # Unregistered domain event raises RuntimeError in save_changes
            dummy_entity = StockItem.provision(uuid4(), "DUMMY", "Dummy", 0, 0, utc_now())[0]
            dummy_entity._raise(_UnregisteredEvent())
            with self.assertRaises(RuntimeError):
                async with inv_db.transaction_scope() as scope:
                    scope.track(dummy_entity)
                    await inv_db.save_changes()

            # A failing outbox row is retried with a delay, then parked once it reaches max attempts.
            # Unversioned wire types are rejected: only "<ClassName>.v1" is accepted.
            users_outbox = OutboxProcessor(users_db, outbox_options)
            unversioned_id = uuid4()
            async with pool.connection() as conn:
                await conn.execute(
                    "INSERT INTO users.outbox_messages (id, type, content, occurred_on_utc) "
                    "VALUES (%s, 'UserRegisteredDomainEvent', '{}'::jsonb, '2000-01-01')",
                    (unversioned_id,),
                )
            with self.assertLogs("modular_monolith.outbox", level="WARNING"):
                await users_outbox.process_batch()
            row = await qe.fetch_one(
                "SELECT processed_on_utc, error, attempt_count, next_attempt_on_utc "
                "FROM users.outbox_messages WHERE id = %s",
                (unversioned_id,),
            )
            assert row is not None
            self.assertIsNone(row["processed_on_utc"])
            self.assertEqual(1, row["attempt_count"])
            self.assertIsNotNone(row["next_attempt_on_utc"])
            self.assertIn("Unsupported outbox event type", str(row["error"]))
            with self.assertLogs("modular_monolith.outbox", level="ERROR") as parked_logs:
                await users_outbox.process_pending()
            self.assertTrue(any("stays parked" in line for line in parked_logs.output))
            self.assertEqual(
                2,
                await qe.fetch_val("SELECT attempt_count FROM users.outbox_messages WHERE id = %s", (unversioned_id,)),
            )
            await users_outbox.process_pending()  # parked rows are no longer claimed
            self.assertEqual(
                2,
                await qe.fetch_val("SELECT attempt_count FROM users.outbox_messages WHERE id = %s", (unversioned_id,)),
            )
            async with pool.connection() as conn:
                await conn.execute("DELETE FROM users.outbox_messages WHERE id = %s", (unversioned_id,))

            # A retried message skips the handlers that already ran, and a cycle ends with the first
            # batch that is not full instead of claiming again.
            ran: list[str] = []

            async def _first(_ev: Any) -> None:
                ran.append("first")

            async def _second(_ev: Any) -> None:
                ran.append("second")
                if ran.count("second") == 1:
                    raise RuntimeError("transient")

            retry_db = ModuleDatabase(pool, "Users", "users", "UsersDbContext")
            retry_db.on(UserProfileUpdatedDomainEvent, "First", _first)
            retry_db.on(UserProfileUpdatedDomainEvent, "Second", _second)
            retry_outbox = OutboxProcessor(retry_db, OutboxOptions(max_attempts=3, retry_delay_seconds=0))
            retried = UserProfileUpdatedDomainEvent(user_id=uuid4(), email="a@b.io", first_name="A", last_name="B")
            async with pool.connection() as conn:
                await conn.execute(
                    "INSERT INTO users.outbox_messages (id, type, content, occurred_on_utc) "
                    "VALUES (%s, 'UserProfileUpdatedDomainEvent.v1', %s::jsonb, now())",
                    (retried.id, json.dumps(encode(retried))),
                )
            with self.assertLogs("modular_monolith.outbox", level="WARNING"):
                await retry_outbox.process_pending()
            self.assertEqual(["first", "second"], ran)
            await retry_outbox.process_pending()
            self.assertEqual(["first", "second", "second"], ran)
            self.assertIsNotNone(
                await qe.fetch_val("SELECT processed_on_utc FROM users.outbox_messages WHERE id = %s", (retried.id,))
            )

            # A committed cancellation must survive a late stock reservation event.
            order_id = uuid4()
            cancelled = OrderCancelledDomainEvent(order_id=order_id, order_number="TEST-ORDER", reason="Early cancel")
            await pool_stage_event(pool, "orders", "OrderCancelledDomainEvent.v1", cancelled.id, encode(cancelled))
            await orders_app.outbox.process_pending()
            self.assertTrue(await diagnostics.wait_for_idle(15))
            self.assertIsNotNone(
                await qe.fetch_one("SELECT order_id FROM inventory.cancelled_orders WHERE order_id = %s", (order_id,))
            )
            self.assertIsNotNone(
                await qe.fetch_one("SELECT order_id FROM shipments.cancelled_orders WHERE order_id = %s", (order_id,))
            )
            reserved = OrderStockReservedDomainEvent(
                order_id=order_id,
                order_number="TEST-ORDER",
                recipient_name="Sam",
                shipping_street="10 Main",
                shipping_city="Leeds",
                shipping_country="UK",
                shipping_postal_code="LS1",
                reserved_items=(),
                customer_id=uuid4(),
            )
            await pool_stage_event(pool, "inventory", "OrderStockReservedDomainEvent.v1", reserved.id, encode(reserved))
            await inv_app.outbox.process_pending()
            self.assertTrue(await diagnostics.wait_for_idle(15))
            self.assertIsNone(await qe.fetch_one("SELECT id FROM shipments.shipments WHERE order_id = %s", (order_id,)))
            self.assertEqual([], diagnostics.dead_letters())

            # Claim-first inbox: concurrent duplicates run the handler once, and so does a redelivery.
            calls = 0

            async def _inner(_ev: Any) -> None:
                nonlocal calls
                calls += 1
                await asyncio.sleep(0.05)

            wrapped = idempotent(inv_db, "inventory.test-idempotent", _inner)
            ev = UserProfileUpdatedIntegrationEvent(uuid4(), utc_now(), uuid4(), "a@b.io", "A", "B")
            await asyncio.gather(wrapped(ev), wrapped(ev))
            await wrapped(ev)
            self.assertEqual(1, calls)

            # A failing handler rolls back its receipt, so the next delivery runs it again.
            failures = 0

            async def _flaky(_ev: Any) -> None:
                nonlocal failures
                failures += 1
                if failures == 1:
                    raise RuntimeError("transient")

            flaky = idempotent(inv_db, "inventory.test-flaky", _flaky)
            ev2 = UserProfileUpdatedIntegrationEvent(uuid4(), utc_now(), uuid4(), "a@b.io", "A", "B")
            with self.assertRaises(RuntimeError):
                await flaky(ev2)
            await flaky(ev2)
            await flaky(ev2)
            self.assertEqual(2, failures)

            # Users edge cases: deactivated user login, external user provisioning/linking
            get_perms_q = GetUserPermissionsQueryHandler(qe)
            login = LoginUserCommandHandler(Argon2idPasswordHasher(), jwt, get_perms_q, users_db).handle
            provision = ProvisionExternalUserCommandHandler(clock, users_db).handle
            register = users_app.register_user.handle
            self.assertTrue((await GetUserQueryHandler(qe).handle(uuid4())).is_failure)

            deact_email = f"deact-{uuid4().hex[:6]}@example.com"
            deact_res = await register(
                RegisterUserCommand(email=deact_email, password="Demo!User123", first_name="D", last_name="U")
            )
            self.assertTrue(deact_res.is_success)
            async with pool.connection() as conn, conn.cursor() as cur:
                await cur.execute("UPDATE users.users SET is_active = FALSE WHERE id = %s", (deact_res.value,))
            deact_login = await login(LoginUserCommand(email=deact_email, password="Demo!User123"))
            self.assertEqual("Users.Deactivated", deact_login.error.code)

            bad_prov = await provision(
                ProvisionExternalUserCommand(identity_id="", email="", first_name="", last_name="")
            )
            self.assertTrue(bad_prov.is_failure)

            link_email = f"link-{uuid4().hex[:6]}@example.com"
            link_reg = await register(
                RegisterUserCommand(email=link_email, password="Demo!User123", first_name="Link", last_name="Me")
            )
            self.assertTrue(link_reg.is_success)
            ext_sub = f"ext-link-{uuid4().hex[:8]}"
            for _ in range(2):  # repeated collisions remain denied and keep the original identity unchanged
                linked = await provision(
                    ProvisionExternalUserCommand(
                        identity_id=ext_sub, email=link_email, first_name="Link", last_name="Me"
                    )
                )
                self.assertTrue(linked.is_failure)

            perm_svc = users_app.permission_service
            ext_perms = await perm_svc.get_or_provision_external_user(
                ExternalIdentityInfo(identity_id=ext_sub, email=link_email, first_name="Link", last_name="Me")
            )
            self.assertTrue(ext_perms.is_failure)
            bad_ext_perms = await perm_svc.get_or_provision_external_user(
                ExternalIdentityInfo(identity_id="", email="", first_name="", last_name="")
            )
            self.assertTrue(bad_ext_perms.is_failure)

            # Inventory handler edge cases
            prov_h = ProvisionStockItemCommandHandler(clock, inv_db)
            resv_h = ReserveOrderStockCommandHandler(clock, inv_db)
            rel_h = ReleaseOrderStockCommandHandler(clock, inv_db)
            com_h = CommitDispatchedStockCommandHandler(clock, inv_db)
            disc_h = MarkStockDiscontinuedCommandHandler(clock, inv_db)

            p_id = uuid4()
            async with inv_db.transaction_scope():
                self.assertEqual({}, await inv_db.get_by_product_ids_for_update([]))
                await prov_h.handle(ProvisionStockItemCommand(p_id, f"EDGE-{p_id.hex[:6]}", "Edge", 5, 1))
                # Idempotent second provision
                await prov_h.handle(ProvisionStockItemCommand(p_id, f"EDGE-{p_id.hex[:6]}", "Edge", 5, 1))

            # Direct update when row_version is None + optimistic concurrency xmin failure
            async with inv_db.transaction_scope():
                item = await inv_db.get_by_product_id(p_id)
                assert item is not None
                item.row_version = None
                inv_db.update_stock_item(item)
                await inv_db.save_changes()
                self.assertIsNotNone(item.row_version)

            with self.assertRaises(RuntimeError):
                async with inv_db.transaction_scope():
                    stale = await inv_db.get_by_product_id(p_id)
                    assert stale is not None
                    stale.row_version = "1"
                    inv_db.update_stock_item(stale)
                    await inv_db.save_changes()

            # Reserve unprovisioned SKU -> creates rejected reservation; second call is idempotent
            rej_order_id = uuid4()
            reserve_cmd = ReserveOrderStockCommand(
                order_id=rej_order_id,
                order_number=f"ORD-UNP-{rej_order_id.hex[:6]}",
                recipient_name="Test",
                shipping_street="1 St",
                shipping_city="City",
                shipping_country="US",
                shipping_postal_code="10001",
                lines=(ReserveOrderStockLine(uuid4(), "MISSING-SKU", "Missing", 1),),
            )
            async with inv_db.transaction_scope():
                await resv_h.handle(reserve_cmd)
                await resv_h.handle(reserve_cmd)
                # Release & Commit on rejected / missing reservation are no-ops
                await rel_h.handle(ReleaseOrderStockCommand(rej_order_id, "ORD-UNP"))
                await com_h.handle(CommitDispatchedStockCommand(rej_order_id, "SHP-1"))
                await disc_h.handle(MarkStockDiscontinuedCommand(uuid4()))

            # A dispatch that lands after the cancellation released the hold still takes the goods off the shelf,
            # and leaves what another order holds reserved untouched.
            rel_pid = uuid4()
            async with inv_db.transaction_scope():
                await prov_h.handle(ProvisionStockItemCommand(rel_pid, f"REL-{rel_pid.hex[:6]}", "Released", 10, 1))

            def _reserve(order: UUID, qty: int) -> ReserveOrderStockCommand:
                return ReserveOrderStockCommand(
                    order,
                    f"ORD-{order.hex[:6]}",
                    "T",
                    "1 St",
                    "City",
                    "US",
                    "10001",
                    (ReserveOrderStockLine(rel_pid, "REL", "Released", qty),),
                )

            late_order, other_order = uuid4(), uuid4()
            for order, qty in ((late_order, 3), (other_order, 4)):
                async with inv_db.transaction_scope():
                    await resv_h.handle(_reserve(order, qty))
            async with inv_db.transaction_scope():
                await rel_h.handle(ReleaseOrderStockCommand(late_order, "ORD-LATE"))
            for _ in range(2):
                async with inv_db.transaction_scope():
                    await com_h.handle(CommitDispatchedStockCommand(late_order, "SHP-LATE"))
            async with inv_db.transaction_scope():
                released = await inv_db.get_by_product_id(rel_pid)
            assert released is not None
            self.assertEqual((7, 4), (released.quantity_on_hand, released.quantity_reserved))

            # Retention deletes processed outbox and inbox rows (and their consumer rows) past the window.
            old_out, old_in, fresh_out = uuid4(), uuid4(), uuid4()
            async with pool.connection() as conn, conn.cursor() as cur:
                await cur.execute(
                    "INSERT INTO orders.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc) "
                    "VALUES (%s, 'Old', '{}', now() - interval '30 days', now() - interval '30 days'), "
                    "(%s, 'Fresh', '{}', now(), now())",
                    (old_out, fresh_out),
                )
                await cur.execute(
                    "INSERT INTO orders.outbox_message_consumers (outbox_message_id, name) VALUES (%s, 'h')",
                    (old_out,),
                )
                await cur.execute(
                    "INSERT INTO orders.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc) "
                    "VALUES (%s, 'Old', '{}', now() - interval '30 days', now() - interval '30 days')",
                    (old_in,),
                )
                await cur.execute(
                    "INSERT INTO orders.inbox_message_consumers (inbox_message_id, name) VALUES (%s, 'h')",
                    (old_in,),
                )
            purger = OutboxProcessor(orders_db, OutboxOptions(max_attempts=2, retry_delay_seconds=0, retention_days=7))
            self.assertGreaterEqual(await purger.purge_expired(), 2)
            async with pool.connection() as conn, conn.cursor() as cur:
                await cur.execute(
                    "SELECT (SELECT COUNT(*) FROM orders.outbox_messages WHERE id IN (%s, %s)) AS outbox, "
                    "(SELECT COUNT(*) FROM orders.outbox_message_consumers WHERE outbox_message_id = %s) AS oc, "
                    "(SELECT COUNT(*) FROM orders.inbox_messages WHERE id = %s) AS inbox, "
                    "(SELECT COUNT(*) FROM orders.inbox_message_consumers WHERE inbox_message_id = %s) AS ic",
                    (old_out, fresh_out, old_out, old_in, old_in),
                )
                counts = await cur.fetchone()
            self.assertEqual({"outbox": 1, "oc": 0, "inbox": 0, "ic": 0}, dict(counts))

            # Orders handler edge cases
            upsert_cust = UpsertCustomerCommandHandler(clock, orders_db)
            place_ord = PlaceOrderCommandHandler(catalog_app.public_api, clock, orders_db)
            missing_cust = uuid4()
            async with orders_db.transaction_scope():
                # No fallback email -> CustomerNotFound
                nf_res = await place_ord.handle(
                    PlaceOrderCommand(
                        customer_id=missing_cust,
                        fallback_email=None,
                        recipient_name=None,
                        shipping_street="1 St",
                        shipping_city="Austin",
                        shipping_country="US",
                        shipping_postal_code="78701",
                        items=(PlaceOrderLineRequest(uuid4(), 1),),
                    )
                )
                self.assertEqual("Orders.CustomerNotFound", nf_res.error.code)

                # With fallback email -> auto-creates customer (then fails on unknown product)
                fb_res = await place_ord.handle(
                    PlaceOrderCommand(
                        customer_id=missing_cust,
                        fallback_email="fallback@example.com",
                        recipient_name=None,
                        shipping_street="1 St",
                        shipping_city="Austin",
                        shipping_country="US",
                        shipping_postal_code="78701",
                        items=(PlaceOrderLineRequest(uuid4(), 1),),
                    )
                )
                self.assertEqual("Orders.ProductUnavailable", fb_res.error.code)

                # Upsert existing customer updates name
                cid = uuid4()
                await upsert_cust.handle(UpsertCustomerCommand(cid, f"{cid}@example.com", "First", "Last", utc_now()))
                await upsert_cust.handle(UpsertCustomerCommand(cid, f"{cid}@example.com", "First2", "Last2", utc_now()))

                # Missing order no-ops; a profile update for a user Orders has not seen yet creates the customer
                await ConfirmOrderStockCommandHandler(clock, orders_db).handle(uuid4())
                await RejectOrderStockCommandHandler(clock, orders_db).handle(uuid4(), "none")
                await MarkOrderShippedCommandHandler(clock, orders_db).handle(uuid4(), "UPS", "T1")
                await MarkOrderDeliveredCommandHandler(clock, orders_db).handle(uuid4())
                unseen_user = uuid4()
                await UserProfileUpdatedIntegrationEventHandler(upsert_cust).handle(
                    UserProfileUpdatedIntegrationEvent(uuid4(), utc_now(), unseen_user, "x@y.io", "X", "Y")
                )
                unseen = await orders_db.get_customer(unseen_user)
                assert unseen is not None
                self.assertEqual(("x@y.io", "X Y"), (unseen.email, unseen.full_name))

            # Shipments handler edge cases: idempotent create + cancel missing / dispatched shipment
            create_ship_h = CreateShipmentForOrderCommandHandler(clock, ship_db)
            cancel_ship_h = CancelShipmentByOrderCommandHandler(clock, ship_db)
            so_id = uuid4()
            async with ship_db.transaction_scope():
                cmd = CreateShipmentForOrderCommand(
                    order_id=so_id,
                    order_number=f"ORD-SHP-{so_id.hex[:6]}",
                    recipient_name="Alice",
                    shipping_street="1 St",
                    shipping_city="Austin",
                    shipping_country="US",
                    shipping_postal_code="78701",
                    items=(ShipmentItemInput(uuid4(), "SKU-1", "Item", 1),),
                )
                s1 = await create_ship_h.handle(cmd)
                s2 = await create_ship_h.handle(cmd)
                self.assertEqual(s1.value, s2.value)
                await cancel_ship_h.handle(uuid4())
                ship_obj = await ship_db.get_shipment_by_order_id(so_id)
                assert ship_obj is not None
                ship_obj.dispatch("UPS", "TRK-EDGE", utc_now())
                ship_db.update_shipment(ship_obj)
                await ship_db.save_changes()
                # Cancel after dispatch is a graceful no-op
                self.assertTrue((await cancel_ship_h.handle(so_id)).is_success)

            # A status change that loses a race is refused: the write only lands on the status it read.
            def _deliver_after_a_competing_change(shipment: Any) -> Any:
                import psycopg

                with psycopg.connect(TEST_DB_URL, autocommit=True) as other:
                    other.execute("UPDATE shipments.shipments SET status = 'Delivered' WHERE id = %s", (shipment.id,))
                return shipment.confirm_delivery(utc_now())

            lost_race = await ship_db.change(s1.value, _deliver_after_a_competing_change)
            self.assertEqual("Shipments.ChangedConcurrently", lost_race.error.code)
            self.assertEqual(ErrorType.CONFLICT, lost_race.error.error_type)
            self.assertEqual(
                0,
                await qe.fetch_val(
                    "SELECT COUNT(*) FROM shipments.outbox_messages "
                    "WHERE type = 'ShipmentDeliveredDomainEvent.v1' AND content->>'shipmentId' = %s",
                    (str(s1.value),),
                ),
            )
            # Inside an open transaction the read runs on that transaction's connection.
            async with ship_db.transaction_scope():
                missing = await ship_db.change(uuid4(), lambda shipment: shipment.confirm_delivery(utc_now()))
            self.assertEqual("Shipments.NotFound", missing.error.code)
        finally:
            await pool.close()


if __name__ == "__main__":
    unittest.main()
