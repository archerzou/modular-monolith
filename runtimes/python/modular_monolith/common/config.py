from __future__ import annotations

import os
from dataclasses import dataclass, field

from modular_monolith.common.trusted_proxies import TrustedProxies


def _env(*names: str) -> str | None:
    for name in names:
        val = os.getenv(name)
        if val:
            return val
    return None


def _parse_bool(raw: str | None, default: bool) -> bool:
    if raw is None or not raw.strip():
        return default
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _parse_int(raw: str | None, default: int) -> int:
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


def parse_database_dsn(database_url: str | None, ado_connection_string: str | None) -> str:
    if database_url and database_url.strip():
        return database_url.strip()

    if ado_connection_string and ado_connection_string.strip():
        raw = ado_connection_string.strip()
        if raw.startswith(("postgres://", "postgresql://")):
            return raw

        kv_map: dict[str, str] = {}
        for part in raw.split(";"):
            segment = part.strip()
            if not segment or "=" not in segment:
                continue
            k, v = segment.split("=", 1)
            key = k.strip().lower()
            val = v.strip()
            if key in ("host", "server", "data source"):
                kv_map["host"] = val
            elif key == "port":
                kv_map["port"] = val
            elif key in ("database", "initial catalog"):
                kv_map["dbname"] = val
            elif key in ("username", "user id", "user", "uid"):
                kv_map["user"] = val
            elif key in ("password", "pwd"):
                kv_map["password"] = val
            elif key in ("ssl mode", "sslmode"):
                mode = val.lower()
                if mode == "verifyca":
                    mode = "verify-ca"
                elif mode == "verifyfull":
                    mode = "verify-full"
                kv_map["sslmode"] = mode

        if kv_map:
            escaped_parts: list[str] = []
            for k, v in kv_map.items():
                escaped = v.replace("\\", "\\\\").replace("'", "\\'")
                escaped_parts.append(f"{k}='{escaped}'")
            return " ".join(escaped_parts)

    return "postgresql://modular_monolith:modular_monolith_dev_password@localhost:5432/modular_monolith"


def is_known_insecure_jwt_secret(secret: str) -> bool:
    normalized = secret.strip().lower()
    return (
        not normalized
        or normalized.startswith("modular-monolith-local-development-jwt-signing-key")
        or normalized.startswith("replace-with-")
        or "change-in-production" in normalized
    )


# All six runtimes cap their database connections at 64, so they offer PostgreSQL the same concurrency.
DATABASE_POOL_SIZE = 64

# Modules with an outbox: users, catalog, inventory, orders, shipments.
OUTBOX_MODULE_COUNT = 5


def max_worker_processes(pool_size: int = DATABASE_POOL_SIZE, module_count: int = OUTBOX_MODULE_COUNT) -> int:
    """The most worker processes the connection budget allows. Each process needs at least two connections
    per module with an outbox: one worker per module holds its connection for a whole batch while the handlers
    it waits for need connections of their own, so a smaller pool can leave every connection held by a batch
    that waits for a handler that cannot get one."""
    return max(1, pool_size // (2 * module_count))


def effective_outbox_workers(configured: int, pool_max: int, module_count: int) -> int:
    """Outbox__Workers limited by one process's connection pool. A worker holds its connection for the
    whole batch while the handlers it waits for need connections of their own, so the claimed batches of
    all modules together may take at most half the pool."""
    return min(max(1, configured), max(1, pool_max // (2 * module_count)))


@dataclass(frozen=True)
class AppSettings:
    port: int
    database_dsn: str
    apply_migrations_on_startup: bool
    seed_demo_data: bool
    auth_mode: str
    oidc_authority: str | None
    oidc_audience: str | None
    oidc_auto_provision_users: bool
    jwt_issuer: str
    jwt_audience: str
    jwt_secret_key: str
    jwt_expiration_minutes: int
    event_bus_channel_capacity: int
    event_bus_max_delivery_attempts: int
    event_bus_initial_retry_delay_ms: int
    cors_allowed_origins: list[str]
    otel_service_name: str
    otlp_endpoint: str | None
    otlp_http_endpoint: str | None
    oidc_require_https_metadata: bool = True
    oidc_metadata_address: str | None = None
    event_bus_transport: str = "InMemory"
    rabbitmq_connection_string: str = "amqp://guest:guest@localhost:5672/"
    rabbitmq_exchange: str = "integration-events"
    # EventBus__ConsumerConcurrency: deliveries of one subscription handled at the same time.
    event_bus_consumer_concurrency: int = 4
    outbox_max_attempts: int = 10
    outbox_retry_delay_seconds: int = 30
    outbox_retention_days: int = 7
    # Outbox__Workers: outbox workers per module in one process, limited by that process's pool.
    outbox_workers: int = 4
    auth_rate_limit_permits: int = 20
    auth_rate_limit_window_seconds: int = 60
    otel_metric_export_interval_ms: int = 60_000
    trusted_proxies: TrustedProxies = field(default_factory=TrustedProxies)
    # Server__Workers: uvicorn worker processes. One process runs on one core; production runs one per core.
    workers: int = 1
    # Server__AccessLog: uvicorn's per-request log line. Off by default: the gateway keeps the access log, and
    # formatting and writing a line per request costs more than routing it.
    access_log: bool = False

    @property
    def pool_size_per_worker(self) -> int:
        """The 64-connection budget every runtime gets, split across the worker processes."""
        return max(1, DATABASE_POOL_SIZE // self.workers)

    @property
    def outbox_workers_per_module(self) -> int:
        """Outbox__Workers after the pool guard, for the pool of one worker process."""
        return effective_outbox_workers(self.outbox_workers, self.pool_size_per_worker, OUTBOX_MODULE_COUNT)

    @property
    def is_oidc_mode(self) -> bool:
        return self.auth_mode.lower() == "oidc"

    @staticmethod
    def from_env() -> AppSettings:
        raw_port = os.getenv("PORT") or os.getenv("ASPNETCORE_HTTP_PORTS") or "8080"
        if ":" in raw_port:
            raw_port = raw_port.rsplit(":", 1)[-1]
        port = _parse_int(raw_port.split(";")[0], 8080)

        dsn = parse_database_dsn(
            _env("DATABASE_URL"),
            _env("ConnectionStrings__Database"),
        )
        apply_migrations = _parse_bool(
            _env("Database__ApplyMigrationsOnStartup", "DATABASE_APPLY_MIGRATIONS"),
            True,
        )
        seed_demo = _parse_bool(
            _env("Database__SeedDemoData", "DATABASE_SEED_DEMO_DATA"),
            True,
        )
        auth_mode = (_env("Authentication__Mode", "AUTH_MODE") or "LocalJwt").strip()
        oidc_authority = (_env("Authentication__Oidc__Authority", "AUTH_OIDC_AUTHORITY") or "").strip() or None
        oidc_audience = (_env("Authentication__Oidc__Audience", "AUTH_OIDC_AUDIENCE") or "").strip() or None
        oidc_metadata_address = (
            _env("Authentication__Oidc__MetadataAddress", "AUTH_OIDC_METADATA_ADDRESS") or ""
        ).strip() or None
        oidc_require_https = _parse_bool(
            _env("Authentication__Oidc__RequireHttpsMetadata", "AUTH_OIDC_REQUIRE_HTTPS"),
            True,
        )
        oidc_auto_provision = _parse_bool(
            _env("Authentication__Oidc__AutoProvisionUsers", "AUTH_OIDC_AUTO_PROVISION_USERS"),
            True,
        )

        env_name = (_env("ASPNETCORE_ENVIRONMENT", "APP_ENV", "PYTHON_ENV") or "").strip().lower()
        is_dev = env_name == "development"

        jwt_issuer = (_env("Jwt__Issuer", "JWT_ISSUER") or "modular-monolith-api").strip()
        jwt_audience = (_env("Jwt__Audience", "JWT_AUDIENCE") or "modular-monolith-web").strip()
        configured_secret = (_env("Jwt__SecretKey", "JWT_SECRET_KEY") or "").strip()
        if configured_secret:
            jwt_secret = configured_secret
        elif is_dev:
            jwt_secret = "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
        else:
            jwt_secret = ""

        if auth_mode.lower() not in {"oidc", "localjwt"}:
            raise ValueError("Authentication__Mode must be LocalJwt or Oidc.")
        if auth_mode.lower() != "oidc":
            if len(jwt_secret.encode("utf-8")) < 64:
                raise ValueError("Jwt__SecretKey must be at least 64 bytes for HS512 in LocalJwt mode.")
            if not is_dev and is_known_insecure_jwt_secret(jwt_secret):
                raise ValueError("Jwt__SecretKey cannot use a development or placeholder secret outside Development.")
        elif not oidc_authority:
            raise ValueError("Authentication__Oidc__Authority must be configured in Oidc mode.")

        elif not oidc_audience:
            raise ValueError("Authentication__Oidc__Audience must be configured in Oidc mode.")

        jwt_exp = _parse_int(
            _env("Jwt__ExpirationInMinutes", "JWT_EXPIRATION_MINUTES"),
            60,
        )

        bus_cap = max(16, _parse_int(_env("EventBus__ChannelCapacity"), 1024))
        bus_attempts = max(1, _parse_int(_env("EventBus__MaxDeliveryAttempts"), 3))
        bus_delay = max(0, _parse_int(_env("EventBus__InitialRetryDelayMs"), 75))
        metric_interval_ms = max(100, _parse_int(_env("OTEL_METRIC_EXPORT_INTERVAL"), 60_000))
        transport = (_env("EventBus__Transport") or "InMemory").strip()
        if transport.lower() not in {"inmemory", "rabbitmq"}:
            raise ValueError("EventBus__Transport must be InMemory or RabbitMq.")

        cors_origins: list[str] = []
        for idx in range(10):
            origin = os.getenv(f"Cors__AllowedOrigins__{idx}")
            if origin and origin.strip():
                cors_origins.append(origin.strip())
        if not cors_origins:
            cors_origins = [
                "http://localhost:3000",
                "http://127.0.0.1:3000",
                "http://localhost:5173",
                "http://127.0.0.1:5173",
            ]

        otel_service = (os.getenv("OTEL_SERVICE_NAME") or "ModularMonolith.Api").strip()
        raw_otlp = (os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT") or "").strip() or None
        raw_otlp_http = (os.getenv("OTEL_EXPORTER_OTLP_HTTP_ENDPOINT") or "").strip() or None
        protocol = (os.getenv("OTEL_EXPORTER_OTLP_PROTOCOL") or "").strip().lower()
        resolved_http = raw_otlp_http
        if not resolved_http and raw_otlp and protocol != "grpc":
            resolved_http = raw_otlp

        workers = max(1, _parse_int(_env("Server__Workers") or "1", 1))
        if workers > max_worker_processes():
            raise ValueError(
                f"Server__Workers={workers} leaves each process {DATABASE_POOL_SIZE // workers} of the "
                f"{DATABASE_POOL_SIZE} database connections, fewer than the {2 * OUTBOX_MODULE_COUNT} "
                f"(two per module) it needs. Use at most {max_worker_processes()} worker processes."
            )

        return AppSettings(
            port=port,
            database_dsn=dsn,
            workers=workers,
            access_log=_parse_bool(_env("Server__AccessLog"), False),
            apply_migrations_on_startup=apply_migrations,
            seed_demo_data=is_dev and auth_mode.lower() == "localjwt" and seed_demo,
            auth_mode=auth_mode,
            oidc_authority=oidc_authority,
            oidc_audience=oidc_audience,
            oidc_auto_provision_users=oidc_auto_provision,
            jwt_issuer=jwt_issuer,
            jwt_audience=jwt_audience,
            jwt_secret_key=jwt_secret,
            jwt_expiration_minutes=jwt_exp,
            event_bus_channel_capacity=bus_cap,
            event_bus_max_delivery_attempts=bus_attempts,
            event_bus_initial_retry_delay_ms=bus_delay,
            cors_allowed_origins=cors_origins,
            otel_service_name=otel_service,
            otlp_endpoint=raw_otlp_http or raw_otlp,
            otlp_http_endpoint=resolved_http,
            otel_metric_export_interval_ms=metric_interval_ms,
            oidc_require_https_metadata=oidc_require_https,
            oidc_metadata_address=oidc_metadata_address,
            event_bus_transport="RabbitMq" if transport.lower() == "rabbitmq" else "InMemory",
            rabbitmq_connection_string=(
                _env("EventBus__RabbitMq__ConnectionString") or "amqp://guest:guest@localhost:5672/"
            ).strip(),
            rabbitmq_exchange=(_env("EventBus__RabbitMq__Exchange") or "integration-events").strip(),
            event_bus_consumer_concurrency=max(1, _parse_int(_env("EventBus__ConsumerConcurrency"), 4)),
            outbox_max_attempts=max(1, _parse_int(_env("Outbox__MaxAttempts"), 10)),
            outbox_retry_delay_seconds=max(0, _parse_int(_env("Outbox__RetryDelaySeconds"), 30)),
            outbox_retention_days=_parse_int(_env("Outbox__RetentionDays"), 7),
            outbox_workers=max(1, _parse_int(_env("Outbox__Workers"), 4)),
            auth_rate_limit_permits=max(1, _parse_int(_env("RateLimiting__AuthPermitLimit"), 20)),
            auth_rate_limit_window_seconds=max(1, _parse_int(_env("RateLimiting__AuthWindowSeconds"), 60)),
            trusted_proxies=TrustedProxies.parse(_env("ForwardedHeaders__TrustedProxies")),
        )
