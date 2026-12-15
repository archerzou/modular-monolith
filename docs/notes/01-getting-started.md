# 01 — Getting Started

## 1. Prerequisites

| Tool | Why | Notes |
| ---- | --- | ----- |
| **Docker Desktop** (with Compose v2) | Runs PostgreSQL 18, Grafana LGTM, the API, Traefik and the web UI | The only requirement for the Docker quick start |
| **.NET SDK 11** (`global.json` pins `11.0.100`, `rollForward: latestFeature`) | Building or running the API outside Docker, running tests, `dotnet run scripts/*.cs` | |
| **Node.js** (20+; the web image and the TS runtime target Node 26) | Running `src/Web` with Vite (`npm run dev`), `npx create-modular-monolith` | |
| `dotnet-ef` tool | Only when you change a module's database schema | `dotnet tool install --global dotnet-ef` |

## 2. Create the `.env` file

From the repo root:

```powershell
# PowerShell (Windows)
Copy-Item .env.example .env
```

```sh
# Git Bash / Linux / macOS
cp .env.example .env
```

`docker-compose.yml` reads `.env` automatically. Every variable has a default in the compose file (`${VAR:-default}`), so
`.env` only overrides those defaults.

> **Why you need `.env`:** without it, Compose starts the API with `ASPNETCORE_ENVIRONMENT=Production`. In Production every runtime
> **refuses to start** with the built-in development JWT key. The `.env.example` values (`Development`) avoid that for local work.

### 2.1 Variables you SHOULD fill in or change

| Variable | `.env.example` value | What to do |
| -------- | -------------------- | ---------- |
| `POSTGRES_PASSWORD` | `change-me-local-postgres-password` | Set your own password. **It only takes effect when the database volume is first created.** If you change it later, run `docker compose down -v` (this deletes the data). |
| `JWT_SECRET_KEY` | `replace-with-at-least-64-byte-...` | Replace with a random secret of **at least 64 bytes** (HS512 requires it). The placeholder is long enough to work locally, but replace it anyway. |
| `DATABASE_SEED_DEMO_DATA` | `false` | Set to **`true`** if you want the demo products, stock and the four sample accounts. Seeding only happens when `ASPNETCORE_ENVIRONMENT=Development`. |

Generate a JWT secret:

```powershell
# PowerShell
# PowerShell (works in Windows PowerShell 5.1 and PowerShell 7)
$b = New-Object byte[] 64; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
```

```sh
# Git Bash / Linux / macOS
openssl rand -base64 64 | tr -d '\n'
```

### 2.2 Variables to check, usually keep the default

| Variable | Default | Meaning |
| -------- | ------- | ------- |
| `APP_RUNTIME` | `dotnet` | Which implementation to build for the `api` container: `dotnet`, `rust`, `go`, `typescript`, `python`, `java`. It selects `runtimes/<runtime>/Dockerfile`. |
| `ASPNETCORE_ENVIRONMENT` | `Development` | Keep `Development` locally. All runtimes read it. Demo seeding needs it. |
| `AUTH_MODE` | `LocalJwt` | `LocalJwt` = the API issues its own HS512 tokens (no setup). `Oidc` = an external IdP (see section 2.4). |
| `DATABASE_APPLY_MIGRATIONS` | `true` | Each module applies its single `InitialCreate` migration at startup. |
| `POSTGRES_DB`, `POSTGRES_USER` | `modular_monolith` | Database name and user. |
| `POSTGRES_PORT` | `5432` | Host port. Change it if you already run PostgreSQL locally. |
| `API_PORT` | `5000` | Host port of the **Traefik gateway** (not the API directly; the API listens on `8080` inside the network). |
| `WEB_PORT` | `3000` | Host port of the React UI. |
| `GRAFANA_PORT`, `OTEL_GRPC_PORT`, `OTEL_HTTP_PORT` | `3001`, `4317`, `4318` | Grafana UI and OTLP ports. |
| `EVENTBUS_TRANSPORT` | `InMemory` | `InMemory` or `RabbitMq`. RabbitMq also needs `--profile rabbitmq`. (The comment above it in `.env.example` still mentions "Channels"/"WireBroker"; those names are out of date. The real values are `InMemory` and `RabbitMq`.) |
| `EVENTBUS_CONSUMER_CONCURRENCY`, `OUTBOX_WORKERS` | `4`, `4` | Parallel saga. Set both to `1` to handle each module's events strictly in the order they were raised. Useful when you are debugging. |
| `EVENTBUS_CHANNEL_CAPACITY`, `EVENTBUS_MAX_DELIVERY_ATTEMPTS`, `EVENTBUS_INITIAL_RETRY_DELAY_MS` | `1024`, `3`, `75` | Bounded queue size and retry policy (75 ms, then 150 ms, then a dead letter). |
| `*_UPSTREAM` (`USERS_`, `CATALOG_`, `INVENTORY_`, `ORDERS_`, `SHIPMENTS_`, `SYSTEM_`) | `http://api:8080` | Where Traefik sends `/api/<module>/*`. Only change this when you extract a module into its own service. |
| `FORWARDED_TRUSTED_PROXIES` | private ranges | Proxies whose `X-Forwarded-For` is trusted (used by the login rate limiter). |
| `JWT_ISSUER`, `JWT_AUDIENCE`, `JWT_EXPIRATION_MINUTES` | — | Local JWT settings. |

### 2.3 Recommended local `.env` for learning

Start from `.env.example` and change only these lines:

```dotenv
APP_RUNTIME=dotnet
ASPNETCORE_ENVIRONMENT=Development
POSTGRES_PASSWORD=<your-password>
DATABASE_SEED_DEMO_DATA=true
AUTH_MODE=LocalJwt
JWT_SECRET_KEY=<output of the generator above>
# Optional while debugging, so events are handled in order:
# EVENTBUS_CONSUMER_CONCURRENCY=1
# OUTBOX_WORKERS=1
```

### 2.4 Only if you use an external identity provider (`AUTH_MODE=Oidc`)

| Variable | Meaning |
| -------- | ------- |
| `AUTH_OIDC_AUTHORITY` | Issuer URL of the IdP (Clerk, Auth0, Entra ID, Cognito, WorkOS, Supabase, Zitadel, Keycloak) |
| `AUTH_OIDC_AUDIENCE` | The API audience expected in access tokens |
| `AUTH_OIDC_METADATA_ADDRESS` | Optional explicit `.well-known/openid-configuration` URL |
| `AUTH_OIDC_REQUIRE_HTTPS` | `true` in production; `false` only for local Keycloak over HTTP |
| `AUTH_OIDC_AUTO_PROVISION_USERS` | Create the local user record on first login (JIT provisioning) |
| `OIDC_CLIENT_ID`, `OIDC_SCOPE`, `OIDC_RESOURCE` | Baked into the **web image at build time** (`VITE_OIDC_*` build args), so rebuild `web` after changing them |
| `KEYCLOAK_PORT`, `KEYCLOAK_ADMIN`, `KEYCLOAK_ADMIN_PASSWORD` | Only for the optional local Keycloak (`docker compose --profile keycloak up -d`) |

Authentication moves to the IdP, but **authorization (roles and permissions) stays in the Users module**. See
`.agents/skills/configure-auth-idp/SKILL.md`. With OIDC, the password-based sample accounts are not seeded.

## 3. Run with Docker Compose

```powershell
# Build and start postgres, otel-lgtm, api, gateway and web (.NET runtime by default)
docker compose up -d --build

# Check status and wait until the gateway reports ready
docker compose ps
curl.exe --fail http://localhost:5000/ready

# Follow the API logs
docker compose logs -f api
```

Switch runtime (same database, gateway and UI):

```powershell
# PowerShell: set the variable for this session, or edit APP_RUNTIME in .env
$env:APP_RUNTIME = "go"; docker compose up -d --build api
```

```sh
# Bash
APP_RUNTIME=rust docker compose up -d --build
```

Use RabbitMQ instead of the in-memory bus:

```sh
# in .env: EVENTBUS_TRANSPORT=RabbitMq
docker compose --profile rabbitmq up -d --build
# RabbitMQ management UI: http://localhost:15672 (guest/guest)
```

Stop and clean up:

```sh
docker compose down        # stop containers, keep the database
docker compose down -v     # stop and DELETE the database volume (needed after schema/password changes)
```

### 3.1 What runs where

| Service | Container | URL on your machine | Notes |
| ------- | --------- | ------------------- | ----- |
| `web` | `modular-monolith-web` | <http://localhost:3000> | React 19 + Tailwind v4 workspace served by nginx |
| `gateway` | `modular-monolith-gateway` | <http://localhost:5000> | Traefik v3. Routes `/api/<module>/*` to the right upstream |
| `api` | `modular-monolith-api` | not published (port 8080 inside) | Always reach it through the gateway |
| `postgres` | `modular-monolith-postgres` | `localhost:5432` | PostgreSQL 18, schemas `users`, `catalog`, `inventory`, `orders`, `shipments` |
| `otel-lgtm` | `modular-monolith-telemetry` | <http://localhost:3001> | Grafana with Tempo (traces), Loki (logs), Prometheus (metrics). Anonymous viewer access |
| `rabbitmq` | profile `rabbitmq` | `:5672`, UI `:15672` | Optional |
| `keycloak` | profile `keycloak` | <http://localhost:8081> | Optional |

### 3.2 Alternative: one app container (`docker-compose.single.yml`)

The parts this repo builds (the API, the Traefik gateway and the nginx-served React UI) can run as **one `app` container**.
PostgreSQL and Grafana LGTM stay separate, because they hold data or already run several processes. The result is 3 containers instead of 5.

```powershell
docker compose -f docker-compose.single.yml up -d --build --remove-orphans
docker compose -f docker-compose.single.yml ps
docker compose -f docker-compose.single.yml logs -f app
docker compose -f docker-compose.single.yml down            # add -v to wipe the database
```

| Container | Ports on your machine | Runs |
| --------- | --------------------- | ---- |
| `modular-monolith-app` | `3000` (UI), `5000` (gateway/API) | `tini` → `start.sh` → nginx (`:80`), Traefik (`:8080`), .NET API (`127.0.0.1:8081`, not exposed) |
| `modular-monolith-postgres` | `POSTGRES_PORT` | PostgreSQL 18 |
| `modular-monolith-telemetry` | `3001`, `4317`, `4318` | Grafana LGTM |

Files: `infra/single-container/Dockerfile` (three-stage build: .NET API on Alpine, Vite UI, then the final image with Traefik
copied from `traefik:v3.8`), `start.sh`, `nginx.conf`, `traefik.yml`. The per-module routes are the same `infra/gateway/dynamic/routes.yml`.

Things to know:

- **.NET only.** `APP_RUNTIME` is ignored in this layout. To try another language, use the normal `docker-compose.yml`.
- **Same project name and database volume** as `docker-compose.yml`, so you can switch layouts and keep your data. Run one layout at a
  time; `--remove-orphans` removes the other layout's containers.
- If any of the three processes exits, the whole container exits and `restart: unless-stopped` brings it back. `docker stop` is graceful.
- The API and Traefik run as the non-root `app` user. Only the nginx master process runs as root.
- The `*_UPSTREAM` values in `.env` (`http://api:8080`) belong to the multi-container layout and are deliberately not passed to `app`.
  The image routes every module to the in-container API. To extract a module, set its upstream in the `app` environment block.

Useful endpoints through the gateway:

- `http://localhost:5000/openapi/v1.json` — OpenAPI document (the API also serves the Scalar UI via `MapScalarApiReference`)
- `http://localhost:5000/ping`, `/health`, `/ready`
- `http://localhost:5000/api/system/architecture` — live module and event bus information (delivery counts, transport)

All ports are bound to `127.0.0.1` only.

## 4. Try the warehouse demo (needs `DATABASE_SEED_DEMO_DATA=true`, `Development`, `LocalJwt`)

Sample accounts:

| Persona | Role | Email | Password |
| ------- | ---- | ----- | -------- |
| Platform Admin | `Admin` | `admin@example.com` | `Demo!Admin123` |
| Catalog Manager | `CatalogManager` | `catalog@example.com` | `Demo!Catalog123` |
| Warehouse Operator | `WarehouseOperator` | `warehouse@example.com` | `Demo!Warehouse123` |
| B2B Buyer | `Customer` | `buyer@example.com` | `Demo!Buyer123` |

Walkthrough (from the README):

1. Open <http://localhost:3000>. In the sidebar, open your account, expand **Sample accounts**, choose **Warehouse Operator**,
   and click **Switch account**.
2. **Inventory** → open `GPU-MOD-H200` → **Order stock**. Supplier `Northline Supply`, quantity 10. The 10 units show as **On order**.
3. **Purchase orders** → open the new order → receive 4 units with reference `Northline-104`. The order becomes
   **Partially Received**. Stock gains 4 on hand plus a **Restock** movement.
4. Submit the same reference and quantity again: nothing changes, because receipts are idempotent. A second delivery needs a new reference.
5. **Cancel outstanding balance**: the 6 undelivered units leave **On order**. The 4 received units stay available.
6. Switch to **B2B Buyer**, place an order, then watch it go from `PendingStock` to `Confirmed` (or `StockRejected`) as the
   saga runs. Switch back to the warehouse operator to pick, pack and dispatch the shipment.
7. Open Grafana (<http://localhost:3001>) → Explore → Tempo and find the trace that spans the gateway, the API, the outbox, the bus,
   the inbox and PostgreSQL.

## 5. Running pieces outside Docker (inner dev loop)

Run the infrastructure in Docker and the API and UI on your machine, so you can use the debugger and hot reload.

```powershell
# 1. Infrastructure only
docker compose up -d postgres otel-lgtm

# 2. API on the host. launchSettings.json uses http://localhost:5000 and Development
#    (appsettings.Development.json turns on migrations, demo seeding and a dev JWT key).
#    appsettings.json expects the password "modular_monolith_dev_password", so pass yours:
#    Use your POSTGRES_PORT (15432 on this machine, because a local PostgreSQL owns 5432).
$env:ConnectionStrings__Database = "Host=localhost;Port=15432;Database=modular_monolith;Username=modular_monolith;Password=<POSTGRES_PASSWORD from .env>;Include Error Detail=true"
dotnet run --project src/Api/ModularMonolith.Api.csproj

# 3. Web UI with Vite (port 5173). It proxies /api, /health and /ready to http://localhost:5000
cd src/Web
npm install
npm run dev
```

Do not start the `gateway` container at the same time: it also uses host port 5000. You can also open `ModularMonolith.slnx` in
Rider and run the `ModularMonolith.Api` profile.

## 6. Verification gates

```powershell
./scripts/verify.ps1 -Fast -SkipWeb                 # zero-warning build + architecture tests + unit tests (.NET)
./scripts/verify.ps1                                # + PostgreSQL Testcontainers integration tests + web build
./scripts/verify.ps1 -Runtime all -Fast -SkipWeb    # every runtime's own fast gate
./scripts/verify.ps1 -Runtime all -Conformance      # black-box conformance suite against all 6 containers
dotnet run scripts/PolyglotCli.cs -- list           # list runtimes
dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime all
```

Integration tests use Testcontainers, so Docker must be running.

## 7. Troubleshooting

| Symptom | Cause / fix |
| ------- | ----------- |
| API container restarts, the log complains about the JWT key | `ASPNETCORE_ENVIRONMENT` is not `Development` (no `.env`?) while using the dev key. Create `.env` or set a real `JWT_SECRET_KEY`. |
| API crashes with "Jwt:SecretKey must be at least 64 bytes long for HS512" | `JWT_SECRET_KEY` is too short. The 64-byte minimum applies **in every environment, including Development**, so a short memorable phrase will not work. Use the generator in section 2.1. |
| "password authentication failed" after changing `POSTGRES_PASSWORD` | The volume keeps the old password. Run `docker compose down -v`. |
| Startup refuses the database, mentioning a different migration | The volume was created by an older version of the template. Run `docker compose down -v`. |
| No sample accounts or products | `DATABASE_SEED_DEMO_DATA` is not `true`, or the environment is not `Development`, or `AUTH_MODE=Oidc` (password accounts are skipped). |
| `ports are not available ... 127.0.0.1:5432 ... forbidden by its access permissions` | A PostgreSQL installed on Windows already listens on 5432. Set `POSTGRES_PORT=15432` in `.env` (on this machine 5433 is in a Windows reserved port range; check with `netsh interface ipv4 show excludedportrange protocol=tcp`). Containers still reach the database on `postgres:5432`; only tools on the host (psql, Rider, `dotnet run`) use the new port. |
| Port already in use (5432, 5000, 3000, 3001) | Change `POSTGRES_PORT` / `API_PORT` / `WEB_PORT` / `GRAFANA_PORT` in `.env`. |
| Order stays `PendingStock` | Check `/api/system/architecture` for dead letters, and `docker compose logs api`. Failed deliveries can be replayed with `POST /api/system/event-bus/dead-letters/{id}/replay`. |
| Changed `OIDC_*` and the UI still uses the old values | Those are build args. Run `docker compose up -d --build web`. |
