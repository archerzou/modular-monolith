import { getOidcProviderDescriptor } from "./banner.mjs";

export function buildKeycloakRealmJson() {
  return `${JSON.stringify(
    {
      realm: "modular-monolith",
      displayName: "Modular Monolith",
      enabled: true,
      sslRequired: "none",
      registrationAllowed: true,
      loginWithEmailAllowed: true,
      duplicateEmailsAllowed: false,
      resetPasswordAllowed: true,
      editUsernameAllowed: false,
      accessTokenLifespan: 3600,
      clients: [
        {
          clientId: "modular-monolith-web",
          name: "Operations Console & Local CLI",
          enabled: true,
          protocol: "openid-connect",
          publicClient: true,
          standardFlowEnabled: true,
          implicitFlowEnabled: false,
          directAccessGrantsEnabled: false,
          serviceAccountsEnabled: false,
          fullScopeAllowed: true,
          rootUrl: "http://localhost:3000",
          baseUrl: "http://localhost:3000",
          redirectUris: [
            "http://localhost:3000/*",
            "http://127.0.0.1:3000/*",
            "http://localhost:5173/*",
            "http://127.0.0.1:5173/*",
          ],
          webOrigins: [
            "http://localhost:3000",
            "http://127.0.0.1:3000",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
          ],
          attributes: {
            "pkce.code.challenge.method": "S256",
            "post.logout.redirect.uris": "+",
          },
          protocolMappers: [
            {
              name: "modular-monolith-api-audience",
              protocol: "openid-connect",
              protocolMapper: "oidc-audience-mapper",
              consentRequired: false,
              config: {
                "included.custom.audience": "modular-monolith-api",
                "id.token.claim": "false",
                "access.token.claim": "true",
                "lightweight.claim": "false",
              },
            },
          ],
        },
      ],
      users: [
        {
          username: "admin@example.com",
          email: "admin@example.com",
          firstName: "Elena",
          lastName: "Vance",
          enabled: true,
          emailVerified: true,
          credentials: [{ type: "password", value: "Demo!Admin123", temporary: false }],
        },
        {
          username: "catalog@example.com",
          email: "catalog@example.com",
          firstName: "Marcus",
          lastName: "Chen",
          enabled: true,
          emailVerified: true,
          credentials: [{ type: "password", value: "Demo!Catalog123", temporary: false }],
        },
        {
          username: "warehouse@example.com",
          email: "warehouse@example.com",
          firstName: "Sora",
          lastName: "Takahashi",
          enabled: true,
          emailVerified: true,
          credentials: [{ type: "password", value: "Demo!Warehouse123", temporary: false }],
        },
        {
          username: "buyer@example.com",
          email: "buyer@example.com",
          firstName: "Liam",
          lastName: "O'Connor",
          enabled: true,
          emailVerified: true,
          credentials: [{ type: "password", value: "Demo!Buyer123", temporary: false }],
        },
      ],
    },
    null,
    2,
  )}\n`;
}

export function buildDockerCompose({
  projectName,
  runtime,
  includeUi,
  authMode = "local-jwt",
  oidcProvider = null,
  eventBus = "in-memory",
}) {
  const safeSlug = projectName.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "modular-monolith";
  const webContext = runtime === "dotnet" ? "./src/Web" : "./web";
  const useLocalKeycloak = authMode === "oidc" && (oidcProvider ?? "keycloak") === "keycloak";

  const keycloakBlock = useLocalKeycloak
    ? `
  keycloak:
    image: quay.io/keycloak/keycloak:26.1
    container_name: ${safeSlug}-keycloak
    restart: unless-stopped
    command: start-dev --import-realm
    environment:
      KC_BOOTSTRAP_ADMIN_USERNAME: \${KEYCLOAK_ADMIN:-admin}
      KC_BOOTSTRAP_ADMIN_PASSWORD: \${KEYCLOAK_ADMIN_PASSWORD:-admin}
      KC_HOSTNAME: http://localhost:\${KEYCLOAK_PORT:-8081}
      KC_HOSTNAME_BACKCHANNEL_DYNAMIC: "true"
      KC_HTTP_ENABLED: "true"
      KC_HEALTH_ENABLED: "true"
    volumes:
      - ./infra/keycloak:/opt/keycloak/data/import:ro
    ports:
      - "127.0.0.1:\${KEYCLOAK_PORT:-8081}:8080"
    healthcheck:
      test: ["CMD", "/bin/bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/9000 && printf 'GET /health/ready HTTP/1.1\\\\r\\\\nHost: localhost\\\\r\\\\nConnection: close\\\\r\\\\n\\\\r\\\\n' >&3 && grep -q '200 OK' <&3"]
      interval: 5s
      timeout: 3s
      retries: 25
`
    : "";

  const useRabbitMq = eventBus === "rabbitmq";
  const rabbitMqBlock = useRabbitMq
    ? `
  rabbitmq:
    image: rabbitmq:4.2-management-alpine
    container_name: ${safeSlug}-rabbitmq
    restart: unless-stopped
    ports:
      - "127.0.0.1:\${RABBITMQ_PORT:-5672}:5672"
      - "127.0.0.1:\${RABBITMQ_MANAGEMENT_PORT:-15672}:15672"
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"]
      interval: 5s
      timeout: 5s
      retries: 20
`
    : "";
  const rabbitMqDependency = useRabbitMq
    ? `
      rabbitmq:
        condition: service_healthy`
    : "";

  const keycloakDependency = useLocalKeycloak
    ? `
      keycloak:
        condition: service_healthy`
    : "";

  const authEnvBlock = useLocalKeycloak
    ? `      Authentication__Mode: \${AUTH_MODE:-Oidc}
      Authentication__Oidc__Authority: \${AUTH_OIDC_AUTHORITY:-http://localhost:8081/realms/modular-monolith}
      Authentication__Oidc__Audience: \${AUTH_OIDC_AUDIENCE:-modular-monolith-api}
      Authentication__Oidc__MetadataAddress: \${AUTH_OIDC_METADATA_ADDRESS:-http://keycloak:8080/realms/modular-monolith/.well-known/openid-configuration}
      Authentication__Oidc__RequireHttpsMetadata: \${AUTH_OIDC_REQUIRE_HTTPS:-false}
      Authentication__Oidc__AutoProvisionUsers: \${AUTH_OIDC_AUTO_PROVISION_USERS:-true}`
    : `      Authentication__Mode: \${AUTH_MODE:-LocalJwt}
      Authentication__Oidc__Authority: \${AUTH_OIDC_AUTHORITY:-}
      Authentication__Oidc__Audience: \${AUTH_OIDC_AUDIENCE:-}
      Authentication__Oidc__MetadataAddress: \${AUTH_OIDC_METADATA_ADDRESS:-}
      Authentication__Oidc__RequireHttpsMetadata: \${AUTH_OIDC_REQUIRE_HTTPS:-true}
      Authentication__Oidc__AutoProvisionUsers: \${AUTH_OIDC_AUTO_PROVISION_USERS:-true}`;

  const webBlock = includeUi
    ? `
  web:
    build:
      context: ${webContext}
      dockerfile: Dockerfile
      args:
        VITE_OIDC_CLIENT_ID: \${OIDC_CLIENT_ID:-modular-monolith-web}
        VITE_OIDC_SCOPE: \${OIDC_SCOPE:-openid profile email}
        VITE_OIDC_RESOURCE: \${OIDC_RESOURCE:-}
    container_name: ${safeSlug}-web
    restart: unless-stopped
    depends_on:
      gateway:
        condition: service_healthy
    ports:
      - "127.0.0.1:\${WEB_PORT:-3000}:80"
`
    : "";

  return `name: ${safeSlug}

services:
  postgres:
    image: postgres:18-alpine
    container_name: ${safeSlug}-postgres
    restart: unless-stopped
    environment:
      POSTGRES_DB: \${POSTGRES_DB:-modular_monolith}
      POSTGRES_USER: \${POSTGRES_USER:-modular_monolith}
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD:-modular_monolith_dev_password}
    ports:
      - "127.0.0.1:\${POSTGRES_PORT:-5432}:5432"
    volumes:
      - ${safeSlug}-postgres-data:/var/lib/postgresql
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U \${POSTGRES_USER:-modular_monolith} -d \${POSTGRES_DB:-modular_monolith}"]
      interval: 3s
      timeout: 3s
      retries: 20

  otel-lgtm:
    image: grafana/otel-lgtm:latest
    container_name: ${safeSlug}-telemetry
    restart: unless-stopped
    environment:
      GF_AUTH_ANONYMOUS_ENABLED: "true"
      GF_AUTH_ANONYMOUS_ORG_ROLE: "Viewer"
      GF_AUTH_DISABLE_LOGIN_FORM: "false"
    ports:
      - "127.0.0.1:\${GRAFANA_PORT:-3001}:3000"
      - "127.0.0.1:\${OTEL_GRPC_PORT:-4317}:4317"
      - "127.0.0.1:\${OTEL_HTTP_PORT:-4318}:4318"
${keycloakBlock}${rabbitMqBlock}
  api:
    build:
      context: .
      dockerfile: Dockerfile
      args:
        VITE_OIDC_CLIENT_ID: \${OIDC_CLIENT_ID:-modular-monolith-web}
        VITE_OIDC_SCOPE: \${OIDC_SCOPE:-openid profile email}
        VITE_OIDC_RESOURCE: \${OIDC_RESOURCE:-}
    container_name: ${safeSlug}-api
    restart: unless-stopped
    depends_on:
      postgres:
        condition: service_healthy
      otel-lgtm:
        condition: service_started${keycloakDependency}${rabbitMqDependency}
    environment:
      ASPNETCORE_ENVIRONMENT: \${ASPNETCORE_ENVIRONMENT:-Development}
      ASPNETCORE_HTTP_PORTS: "8080"
      PORT: "8080"
      DATABASE_URL: "postgres://\${POSTGRES_USER:-modular_monolith}:\${POSTGRES_PASSWORD:-modular_monolith_dev_password}@postgres:5432/\${POSTGRES_DB:-modular_monolith}"
      ConnectionStrings__Database: "Host=postgres;Port=5432;Database=\${POSTGRES_DB:-modular_monolith};Username=\${POSTGRES_USER:-modular_monolith};Password=\${POSTGRES_PASSWORD:-modular_monolith_dev_password};Include Error Detail=true"
      Database__ApplyMigrationsOnStartup: \${DATABASE_APPLY_MIGRATIONS:-true}
      Database__SeedDemoData: \${DATABASE_SEED_DEMO_DATA:-false}
${authEnvBlock}
      Jwt__Issuer: \${JWT_ISSUER:-modular-monolith-api}
      Jwt__Audience: \${JWT_AUDIENCE:-modular-monolith-web}
      Jwt__SecretKey: \${JWT_SECRET_KEY:-modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!}
      Jwt__ExpirationInMinutes: \${JWT_EXPIRATION_MINUTES:-480}
      EventBus__Transport: \${EVENTBUS_TRANSPORT:-${useRabbitMq ? "RabbitMq" : "InMemory"}}
      EventBus__RabbitMq__ConnectionString: \${EVENTBUS_RABBITMQ_CONNECTION_STRING:-amqp://guest:guest@rabbitmq:5672/}
      EventBus__ChannelCapacity: \${EVENTBUS_CHANNEL_CAPACITY:-1024}
      EventBus__MaxDeliveryAttempts: \${EVENTBUS_MAX_DELIVERY_ATTEMPTS:-3}
      EventBus__InitialRetryDelayMs: \${EVENTBUS_INITIAL_RETRY_DELAY_MS:-75}
      EventBus__ConsumerConcurrency: \${EVENTBUS_CONSUMER_CONCURRENCY:-4}
      Outbox__Workers: \${OUTBOX_WORKERS:-4}
      Cors__AllowedOrigins__0: "http://localhost:\${WEB_PORT:-3000}"
      Cors__AllowedOrigins__1: "http://127.0.0.1:\${WEB_PORT:-3000}"
      Cors__AllowedOrigins__2: "http://localhost:5173"
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://otel-lgtm:4317"
      OTEL_EXPORTER_OTLP_HTTP_ENDPOINT: "http://otel-lgtm:4318"
      OTEL_EXPORTER_OTLP_PROTOCOL: "grpc"
      OTEL_SERVICE_NAME: "${projectName}.Api"
    expose:
      - "8080"

  gateway:
    image: traefik:v3.8
    container_name: ${safeSlug}-gateway
    restart: unless-stopped
    depends_on:
      api:
        condition: service_started
      otel-lgtm:
        condition: service_started
    environment:
      USERS_UPSTREAM: \${USERS_UPSTREAM:-http://api:8080}
      CATALOG_UPSTREAM: \${CATALOG_UPSTREAM:-http://api:8080}
      INVENTORY_UPSTREAM: \${INVENTORY_UPSTREAM:-http://api:8080}
      ORDERS_UPSTREAM: \${ORDERS_UPSTREAM:-http://api:8080}
      SHIPMENTS_UPSTREAM: \${SHIPMENTS_UPSTREAM:-http://api:8080}
      SYSTEM_UPSTREAM: \${SYSTEM_UPSTREAM:-http://api:8080}
    volumes:
      - ./infra/gateway/traefik.yml:/etc/traefik/traefik.yml:ro
      - ./infra/gateway/dynamic:/etc/traefik/dynamic:ro
    ports:
      - "127.0.0.1:\${API_PORT:-5000}:8080"
    healthcheck:
      test: ["CMD", "traefik", "healthcheck", "--ping"]
      interval: 5s
      timeout: 3s
      retries: 10
${webBlock}
volumes:
  ${safeSlug}-postgres-data:
`;
}

export function buildEnvExample({ projectName, mode, authMode, oidcProvider = null, includeUi, eventBus = "in-memory" }) {
  const isOidc = authMode === "oidc";
  const provider = isOidc ? getOidcProviderDescriptor(oidcProvider ?? "keycloak") : null;
  const isLocalKeycloak = Boolean(provider?.localDocker);

  const upstreams =
    mode === "skeleton"
      ? `USERS_UPSTREAM=http://api:8080
SYSTEM_UPSTREAM=http://api:8080`
      : `USERS_UPSTREAM=http://api:8080
CATALOG_UPSTREAM=http://api:8080
INVENTORY_UPSTREAM=http://api:8080
ORDERS_UPSTREAM=http://api:8080
SHIPMENTS_UPSTREAM=http://api:8080
SYSTEM_UPSTREAM=http://api:8080`;

  const authBlock = isLocalKeycloak
    ? `# --- Authentication (Local Keycloak OIDC in Docker + In-App RBAC) ---
# Keycloak boots automatically at http://localhost:8081 with the pre-imported 'modular-monolith' realm.
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=${provider.authority}
AUTH_OIDC_AUDIENCE=${provider.audience}
AUTH_OIDC_REQUIRE_HTTPS=false
AUTH_OIDC_AUTO_PROVISION_USERS=true
# Leave blank when running the API on localhost; docker-compose.yml defaults it to http://keycloak:8080/...
AUTH_OIDC_METADATA_ADDRESS=

# Local Keycloak container settings (Admin Console: http://localhost:8081)
KEYCLOAK_PORT=8081
KEYCLOAK_ADMIN=admin
KEYCLOAK_ADMIN_PASSWORD=admin`
    : isOidc && provider
      ? `# --- Authentication (Manual OIDC Setup: ${provider.shortLabel} + In-App RBAC) ---
# Replace the placeholder values below with your ${provider.shortLabel} tenant details.
# Full recipes for Clerk, Auth0, Entra ID, Cognito, WorkOS, Supabase, Zitadel, and Keycloak:
#   .agents/skills/configure-auth-idp/SKILL.md
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=${provider.authority}
AUTH_OIDC_AUDIENCE=${provider.audience}
AUTH_OIDC_REQUIRE_HTTPS=true
AUTH_OIDC_AUTO_PROVISION_USERS=true
AUTH_OIDC_METADATA_ADDRESS=`
      : `# --- Authentication ("LocalJwt" or "Oidc" for Keycloak, Clerk, Auth0, Entra ID, Cognito, WorkOS, Supabase, Zitadel) ---
AUTH_MODE=LocalJwt
AUTH_OIDC_AUTHORITY=
AUTH_OIDC_AUDIENCE=
AUTH_OIDC_REQUIRE_HTTPS=true
AUTH_OIDC_AUTO_PROVISION_USERS=true
AUTH_OIDC_METADATA_ADDRESS=`;

  return `# ==============================================================================
# ${projectName} — Modular Monolith Environment (.env.example)
# Copy to \`.env\` before booting: cp .env.example .env
# ==============================================================================

# --- PostgreSQL 18 (Strict Schema-per-Module · 0 tables in public) ---
POSTGRES_DB=modular_monolith
POSTGRES_USER=modular_monolith
POSTGRES_PASSWORD=change-me-local-postgres-password
POSTGRES_PORT=5432

# --- API Host & Traefik v3 Strangler-Fig Edge Gateway ---
ASPNETCORE_ENVIRONMENT=Development
API_PORT=5000
DATABASE_APPLY_MIGRATIONS=true
DATABASE_SEED_DEMO_DATA=false

# Per-module upstream targets behind Traefik v3 (override any hot module to extract it):
${upstreams}

${authBlock}

# --- Local JWT Settings (used when AUTH_MODE=LocalJwt; HS512 requires >= 64 UTF-8 bytes) ---
JWT_ISSUER=modular-monolith-api
JWT_AUDIENCE=modular-monolith-web
JWT_SECRET_KEY=replace-with-at-least-64-byte-cryptographically-random-signing-secret-key!
JWT_EXPIRATION_MINUTES=480

# --- Event Bus: InMemory (bounded channels in the process) or RabbitMq (durable broker) ---
EVENTBUS_TRANSPORT=${eventBus === "rabbitmq" ? "RabbitMq" : "InMemory"}
EVENTBUS_RABBITMQ_CONNECTION_STRING=amqp://guest:guest@rabbitmq:5672/
EVENTBUS_CHANNEL_CAPACITY=1024
EVENTBUS_MAX_DELIVERY_ATTEMPTS=3
EVENTBUS_INITIAL_RETRY_DELAY_MS=75
# Concurrent deliveries per subscription and outbox workers per module; 1 and 1 keep strict event order.
EVENTBUS_CONSUMER_CONCURRENCY=4
OUTBOX_WORKERS=4
${
  includeUi
    ? `
# --- React 19 + TailwindCSS v4 Operations UI ---
WEB_PORT=3000
`
    : ""
}
# --- Grafana OpenTelemetry Stack (\`grafana/otel-lgtm\`: Tempo, Loki, Prometheus + MCP) ---
GRAFANA_PORT=3001
OTEL_GRPC_PORT=4317
OTEL_HTTP_PORT=4318
`;
}

export function buildSkeletonTraefikRoutes() {
  return `# ==============================================================================
# Edge Gateway — Dynamic Per-Module Strangler-Fig Routing Table (Skeleton Mode)
# Add a dedicated router + service whenever you scaffold a new Bounded Context.
# ==============================================================================

http:
  routers:
    users-router:
      entryPoints: [web]
      rule: "Path(\`/api/users\`) || PathPrefix(\`/api/users/\`)"
      priority: 100
      middlewares: [users-header]
      service: users-service

    # Example when adding a new Billing module:
    # billing-router:
    #   entryPoints: [web]
    #   rule: "Path(\`/api/billing\`) || PathPrefix(\`/api/billing/\`)"
    #   priority: 100
    #   service: billing-service

    system-router:
      entryPoints: [web]
      rule: "PathPrefix(\`/\`)"
      priority: 1
      middlewares: [system-header]
      service: system-service

  middlewares:
    users-header:
      headers:
        customResponseHeaders:
          X-ModularMonolith-Module: "Users"
    system-header:
      headers:
        customResponseHeaders:
          X-ModularMonolith-Module: "System"

  services:
    users-service:
      loadBalancer:
        servers:
          - url: '{{ or (env "USERS_UPSTREAM") "http://api:8080" }}'
    system-service:
      loadBalancer:
        servers:
          - url: '{{ or (env "SYSTEM_UPSTREAM") "http://api:8080" }}'
`;
}

export function buildCiWorkflow({ runtime, includeUi, eventBus = "in-memory" }) {
  const webDir = runtime === "dotnet" ? "src/Web" : "web";
  // Every gate runs the full suite: the job's PostgreSQL 18 service backs the integration tests
  // (APP_TEST_DATABASE_URL; .NET starts its own with Testcontainers), and the RabbitMQ service runs
  // them over the broker when the project uses it.
  const verify = runtime === "dotnet" ? "./verify.sh --skip-web" : "./verify.sh";
  const setupStepsByRuntime = {
    dotnet: `      - uses: actions/setup-dotnet@v6
        with:
          global-json-file: global.json`,
    rust: `      - uses: Swatinem/rust-cache@v2`,
    go: `      - uses: actions/setup-go@v7
        with:
          go-version-file: go.mod
          cache-dependency-path: go.sum`,
    typescript: `      - uses: actions/setup-node@v7
        with:
          node-version: "26"
          cache: "npm"
          cache-dependency-path: package-lock.json
      - run: npm ci`,
    python: `      - uses: actions/setup-python@v7
        with:
          python-version: "3.15"`,
    java: `      - uses: actions/setup-java@v6
        with:
          distribution: "temurin"
          java-version: "27"
          cache: "maven"`,
  };
  const useRabbitMq = eventBus === "rabbitmq";
  const rabbitMqService = useRabbitMq
    ? `
      rabbitmq:
        image: rabbitmq:4.2-alpine
        ports: ["5672:5672"]
        options: >-
          --health-cmd "rabbitmq-diagnostics -q ping"
          --health-interval 5s --health-timeout 5s --health-retries 20`
    : "";
  const rabbitMqEnv = useRabbitMq
    ? `
      APP_TEST_EVENT_BUS: rabbitmq
      APP_TEST_RABBITMQ_URL: amqp://guest:guest@localhost:5672/`
    : "";
  const verifyJob = `    services:
      postgres:
        image: postgres:18-alpine
        env:
          POSTGRES_USER: modular_monolith
          POSTGRES_PASSWORD: modular_monolith_ci
          POSTGRES_DB: modular_monolith_test
        ports: ["5432:5432"]
        options: >-
          --health-cmd "pg_isready -U modular_monolith -d modular_monolith_test"
          --health-interval 3s --health-timeout 3s --health-retries 20${rabbitMqService}
    env:
      APP_TEST_DATABASE_URL: postgres://modular_monolith:modular_monolith_ci@localhost:5432/modular_monolith_test${rabbitMqEnv}
    steps:
      - uses: actions/checkout@v7
${setupStepsByRuntime[runtime]}
      - name: Build, guardrails, unit and integration tests
        run: chmod +x ./verify.sh && ${verify}`;

  const webJob = includeUi
    ? `
  verify-web:
    name: Verify React 19 UI & Traefik Gateway
    runs-on: ubuntu-latest
    timeout-minutes: 8
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with:
          node-version: "26"
          cache: "npm"
          cache-dependency-path: ${webDir}/package-lock.json
      - name: Build Production Web Bundle
        run: |
          npm --prefix ${webDir} ci
          npm --prefix ${webDir} run build
`
    : "";

  return `name: CI

on:
  push:
    branches: [main]
    paths-ignore:
      - "docs/**"
      - "**/*.md"
      - ".agents/**"
  pull_request:
    paths-ignore:
      - "docs/**"
      - "**/*.md"
      - ".agents/**"
  workflow_dispatch:

concurrency:
  group: \${{ github.workflow }}-\${{ github.ref }}
  cancel-in-progress: true

permissions:
  contents: read

jobs:
  verify-monolith:
    name: Verify Modular Monolith (${runtime})
    runs-on: ubuntu-latest
    timeout-minutes: 20
${verifyJob}
${webJob}`;
}

export function buildAgentsMd({ projectName, runtimeDescriptor, mode, includeUi }) {
  const uiLocation = runtimeDescriptor.id === "dotnet" ? "src/Web" : "web";
  const moduleTable =
    mode === "skeleton"
      ? `| Module | PostgreSQL Schema | Responsibility | Published Seams | Subscribed Topics |
| :--- | :--- | :--- | :--- | :--- |
| **Users** | \`users\` | Accounts, \`Argon2id\` credentials, \`HS512\` JWT / OIDC JWKS JIT, RBAC permissions. | \`Users.Contracts\` | — |
| *(Your Domain Modules)* | \`<module_schema>\` | Define your Bounded Contexts in \`DOMAIN_BRIEF.md\` and scaffold via \`.agents/skills/domain-adaptation/SKILL.md\`. | \`<Module>.Contracts\` | — |`
      : `| Module | PostgreSQL Schema | Responsibility | Published Seams | Subscribed Topics |
| :--- | :--- | :--- | :--- | :--- |
| **Users** | \`users\` | Accounts, \`Argon2id\` credentials, \`HS512\` JWT / OIDC JWKS JIT, RBAC permissions. | \`Users.Contracts\` | — |
| **Catalog** | \`catalog\` | Categories, SKUs, pricing, lifecycle (\`Draft\` -> \`Active\` -> \`Discontinued\`). | \`Catalog.Contracts\` (events + \`ICatalogPublicApi\`) | — |
| **Inventory** | \`inventory\` | Warehouse stock, \`FOR UPDATE\` order stock reservations, movements, low-stock alerts. | \`Inventory.Contracts\` | \`product-published\`, \`product-discontinued\`, \`order-placed\`, \`order-cancelled\`, \`shipment-dispatched\` |
| **Orders** | \`orders\` | Local customer projection, purchase orders, stock confirmation / \`StockRejected\` saga compensation. | \`Orders.Contracts\` | \`user-registered\`, \`user-profile-updated\`, \`order-stock-reserved\`, \`order-stock-rejected\`, \`shipment-dispatched\`, \`shipment-delivered\` |
| **Shipments** | \`shipments\` | Warehouse fulfillment (\`Pending\` -> \`Picking\` -> \`Packed\` -> \`Dispatched\` -> \`Delivered\`). | \`Shipments.Contracts\` | \`order-stock-reserved\`, \`order-cancelled\` |`;

  const polyglotNote =
    runtimeDescriptor.id !== "dotnet"
      ? `\n> **Language Adapter Reference**: Also consult \`.agents/skills/polyglot-adapters.md\` for exact \`${runtimeDescriptor.label}\` naming, folder layout, and bounded-channel idioms.\n`
      : "";

  return `# ${projectName} — Modular Monolith Agent Playbook (${runtimeDescriptor.label})

This repository is an **Agentic Modular Monolith Software Factory** scaffolded with \`create-modular-monolith\` targeting **${runtimeDescriptor.label}** (\`${runtimeDescriptor.stack}\`), **PostgreSQL 18** schema-per-module isolation, **Traefik v3** Strangler-Fig edge routing, and **Grafana OpenTelemetry (\`grafana/otel-lgtm\`)**.

## 1. Golden Architectural Rules (Non-Negotiable)

1. **Strict Module Isolation**: Every Bounded Context has a public \`Contracts\` surface (integration events + optional narrow read-only public API) and private \`Domain\`, \`Features\` (one file per use case), and \`Database\` parts. **Never** use another module's \`Domain\`, \`Features\`, or \`Database\`. Keep it simple: no handler, repository, or unit-of-work interfaces.
2. **Schema-per-Module in PostgreSQL 18**: Every module owns an exclusive PostgreSQL schema (\`snake_case\`). **Zero tables are permitted in \`public\`.** Every SQL query MUST qualify \`<module_schema>.<table>\` and NEVER join or read another module's schema.
3. **CQRS & Deterministic Concurrency**: Rich DDD aggregates on writes (with \`SELECT *, xmin ... ORDER BY <id> FOR UPDATE\` on contended resources) and fast read-only SQL projections strictly inside the owning schema.
4. **Bounded-Channel Topic Pub/Sub + Outbox/Inbox**: Domain events persist atomically to \`<schema>.outbox_messages\` (with W3C \`trace_parent\`), route in \`O(1)\` to per-subscriber bounded queues (\`${runtimeDescriptor.channel}\`), and execute idempotently via \`<schema>.inbox_message_consumers\`.
5. **Typed Result Pattern Over Exceptions**: Expected domain/validation errors return typed \`Result\` values mapped to RFC 9457 \`ProblemDetails\` (\`400\`/\`404\`/\`409\` + \`errors[]\`).
6. **Zero-Warning Build & Architecture Guardrails**: Enforced by \`${runtimeDescriptor.guardrail}\`. Never weaken architecture or SQL tests to make a failing change pass.

## 2. Module Ownership & Schema Map

${moduleTable}

## 3. Software Factory Skills Routing
${polyglotNote}
| Task / Goal | Skill to Read First |
| :--- | :--- |
| Adapt this repo to your **business domain** (\`DOMAIN_BRIEF.md\`) | \`.agents/skills/domain-adaptation/SKILL.md\` |
| Scaffold a **new Bounded Context module** end-to-end | \`.agents/skills/scaffold-module/SKILL.md\` |
| Implement a **Command, Query, Aggregate behavior, or HTTP Endpoint** | \`.agents/skills/add-vertical-slice/SKILL.md\` |
| Wire **Integration Events** over Bounded Channels or expose a \`Contracts\` public API | \`.agents/skills/cross-module-messaging/SKILL.md\` |
| Configure **External OIDC Identity Providers** (Clerk, Auth0, Entra, Cognito, Keycloak) | \`.agents/skills/configure-auth-idp/SKILL.md\` |
| Add/modify **PostgreSQL schemas, migrations, \`FOR UPDATE\` locks, or SQL queries** | \`.agents/skills/database-migrations/SKILL.md\` |
| Run quality gates & diagnose boundary/SQL guardrail violations | \`.agents/skills/verify-architecture/SKILL.md\` |
| Query live **Grafana OpenTelemetry (\`otel-lgtm\`)** traces (Tempo), logs (Loki), or metrics | \`.agents/skills/observe-telemetry/SKILL.md\` |${
    includeUi
      ? `\n| Add or update views in the **React 19 + TailwindCSS** UI (\`${uiLocation}\`) | \`.agents/skills/frontend-feature/SKILL.md\` |`
      : ""
  }

## 4. Verification & Local Stack Commands

\`\`\`sh
# Fast inner-loop build, zero-warning linter, architecture/SQL guardrails & unit tests:
./verify.sh          # or ./verify.ps1 on Windows PowerShell

# Boot PostgreSQL 18 + Monolith API + Traefik v3 (:5000) + Grafana OTel (:3001)${includeUi ? " + React UI (:3000)" : ""}:
cp .env.example .env
docker compose up -d --build
\`\`\`
`;
}

export function buildDomainBriefMd({ projectName, runtimeDescriptor }) {
  return `# ${projectName} — Target Domain Specification (\`DOMAIN_BRIEF.md\`)

Fill out the sections below (or ask your AI coding agent to interview you!), then run in **Claude Code, Cursor, Codex, Windsurf, OpenCode, or Antigravity**:

> **Agent Prompt**: *"Read \`AGENTS.md\`, \`.agents/skills/domain-adaptation/SKILL.md\`, and \`DOMAIN_BRIEF.md\`, then scaffold our Bounded Contexts in ${runtimeDescriptor.label}, wire the PostgreSQL schemas and Traefik routes, and verify all architecture guardrails pass."*

---

## 1. Product Vision
- **Product Name**: ${projectName}
- **Core Problem Solved**: *(Describe your product in 2–3 sentences)*

## 2. Bounded Contexts & PostgreSQL 18 Schemas (Aim for 3–6 Cohesive Modules)

| Module Name (PascalCase) | PostgreSQL Schema (\`snake_case\`) | Core Aggregates & Invariants | Key Commands & Queries |
| :--- | :--- | :--- | :--- |
| **Users** *(Included)* | \`users\` | \`User\`, \`Role\`, \`Permission\` (RBAC) | Register, Login / OIDC JIT, AssignRole |
| **Example: Billing** | \`billing\` | \`Subscription\`, \`Invoice\` | CreateSubscription, RecordPayment |
| **Example: Workspaces** | \`workspaces\` | \`Workspace\`, \`Member\` | ProvisionWorkspace, InviteMember |

## 3. Asynchronous Cross-Module Workflows (Outbox -> \`${runtimeDescriptor.channel}\` -> Inbox)
- \`UserRegistered\` (\`users\`) -> provisions default member profile in \`workspaces\`.
- *(List your domain events and which downstream modules subscribe to them)*

## 4. Roles & Permissions (In-App RBAC)
- \`Admin\`: Full platform access
- \`Member\`: Standard tenant access
`;
}

export function buildProjectReadme({
  projectName,
  runtimeDescriptor,
  mode,
  includeUi,
  authMode = "local-jwt",
  oidcProvider = null,
  eventBus = "in-memory",
}) {
  const provider = authMode === "oidc" ? getOidcProviderDescriptor(oidcProvider ?? "keycloak") : null;
  const isLocalKeycloak = Boolean(provider?.localDocker);
  const useRabbitMq = eventBus === "rabbitmq";
  const eventBusBullet = useRabbitMq
    ? "- **RabbitMQ Event Bus** (durable topic exchange, one queue + dead-letter queue per subscription) behind the same `IEventBus` seam as the in-memory bus, fed by a `FOR UPDATE SKIP LOCKED` transactional outbox and an idempotent inbox"
    : `- **In-Process Bounded-Channel Topic Pub/Sub** (\`${runtimeDescriptor.channel}\`) + Transactional Outbox (\`FOR UPDATE SKIP LOCKED\`) & Idempotent Inbox. To move to a broker, add a RabbitMQ service and set \`EVENTBUS_TRANSPORT=RabbitMq\` (every runtime ships the RabbitMQ bus)`;
  const rabbitMqEndpointLine = useRabbitMq ? "- **RabbitMQ Management UI**: `http://localhost:15672` (`guest` / `guest`)\n" : "";
  const keycloakEndpointLine = isLocalKeycloak
    ? "- **Keycloak OIDC Identity Provider**: `http://localhost:8081` (Admin Console: `admin` / `admin`, Realm: `modular-monolith`, Client: `modular-monolith-web`)\n"
    : "";
  const authSection = isLocalKeycloak
    ? `
## Local OIDC Authentication (Keycloak)

This local Compose profile imports the [development realm](./infra/keycloak/modular-monolith-realm.json) with four sample identities. Open the console and select **Sign In** to authenticate through Keycloak with authorization code and PKCE. Each newly provisioned account starts as a Customer. Use a verified administrator to grant staff roles.

- \`admin@example.com\` / \`Demo!Admin123\`
- \`catalog@example.com\` / \`Demo!Catalog123\`
- \`warehouse@example.com\` / \`Demo!Warehouse123\`
- \`buyer@example.com\` / \`Demo!Buyer123\`
`
    : provider
      ? `
## Manual OIDC Setup (${provider.shortLabel})

Update \`AUTH_OIDC_AUTHORITY\` and \`AUTH_OIDC_AUDIENCE\` in \`.env\` with your **${provider.shortLabel}** tenant credentials before booting. See [\`.agents/skills/configure-auth-idp/SKILL.md\`](./.agents/skills/configure-auth-idp/SKILL.md) for provider recipes and claim mapping options.
`
      : "";

  const receivingQuickstart = mode === "reference" && includeUi ? `
### Receive a supplier delivery

In a seeded workspace, open your account at the bottom of the sidebar and switch to **Warehouse Operator** under **Sample accounts**. From **Inventory**, open a SKU and choose **Order stock**. Order 10 units from a supplier, then open the order under **Purchase orders** and record a delivery of 4 units with its packing slip reference. The stock ledger gains 4 units and the order shows 6 outstanding. Receive the balance later or cancel the outstanding units.
` : "";

  return `<p align="center">
  <img src="./docs/assets/banner.svg" alt="${projectName} — Modular Monolith Software Factory" width="100%" />
</p>

# ${projectName}

Production-grade **Modular Monolith** in **${runtimeDescriptor.label}** (\`${runtimeDescriptor.stack}\`), scaffolded with [\`create-modular-monolith\`](https://modularmonolith.com).

- **Strict Bounded Context Isolation** enforced on every build via \`${runtimeDescriptor.guardrail}\`
- **PostgreSQL 18 Schema-per-Module** (\`0\` tables in \`public\`, static SQL \`<schema>.<table>\` scanner)
${eventBusBullet}
- **Traefik v3 Strangler-Fig Edge Gateway** (\`infra/gateway/\` on \`:5000\` — extract any hot module by flipping one \`*_UPSTREAM\` env var)
- **Grafana OpenTelemetry Stack (\`grafana/otel-lgtm\`)** on \`http://localhost:3001\` (Tempo distributed traces, Loki logs, Prometheus metrics) + pre-wired **Grafana MCP (\`.mcp.json\`)**
- **Universal AI Agent Support** out of the box (\`AGENTS.md\`, \`CLAUDE.md\`, \`.mcp.json\`, and \`.agents/skills/\`)

## Quickstart

\`\`\`sh
# 1. Verify compiler, architecture & SQL schema guardrails, and unit tests
./verify.sh          # Windows PowerShell: ./verify.ps1

# 2. Boot PostgreSQL 18 + Monolith + Traefik v3 + Grafana OpenTelemetry${useRabbitMq ? " + RabbitMQ" : ""}${isLocalKeycloak ? " + Keycloak OIDC" : ""}${includeUi ? " + React 19 UI" : ""}
cp .env.example .env
docker compose up -d --build
\`\`\`

### Local Endpoints
${includeUi ? "- **Operations Console (React 19)**: `http://localhost:3000`\n" : ""}- **Traefik v3 Edge Gateway & API**: \`http://localhost:5000\` (\`/health\`, \`/ready\`, \`/openapi/v1.json\`, \`/api/system/architecture\`)
${keycloakEndpointLine}${rabbitMqEndpointLine}- **Grafana OpenTelemetry UI (Tempo / Loki / Prometheus)**: \`http://localhost:3001\`
${authSection}${receivingQuickstart}${
    mode === "skeleton"
      ? `
## Next Step: Adapt to Your Business Domain

1. Describe your target modules and workflows in [\`DOMAIN_BRIEF.md\`](./DOMAIN_BRIEF.md).
2. Open **any AI coding agent** (Claude Code, Cursor, Codex, Antigravity, Windsurf, OpenCode) in this directory and prompt:
   > *"Adapt this modular monolith to \`DOMAIN_BRIEF.md\` following \`.agents/skills/domain-adaptation/SKILL.md\` and verify all guardrails pass."*
`
      : `
## Re-Targeting to Your Own Domain

Open **any AI coding agent** in this folder and prompt:
> *"Use \`.agents/skills/domain-adaptation/SKILL.md\` to replace the sample commerce modules with <your domain> and verify all architecture guardrails pass."*
`
  }
`;
}

export function buildDotnetRootVerifyPs1({ includeUi }) {
  return `#!/usr/bin/env pwsh
param(
    [switch]$Fast,
    [switch]$SkipWeb
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Push-Location $Root

try {
    Write-Host "==> [.NET 11] Building solution (TreatWarningsAsErrors + SonarAnalyzer)..." -ForegroundColor Cyan
    dotnet build ModularMonolith.slnx -c Release --nologo /warnaserror
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> [.NET 11] Running Architecture & Schema-per-Module Guardrails..." -ForegroundColor Cyan
    dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj -c Release --no-build --nologo
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    Write-Host "==> [.NET 11] Running Domain & EventBus Unit Tests..." -ForegroundColor Cyan
    dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj -c Release --no-build --nologo
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

    if ((-not $Fast) -and (Test-Path "tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj")) {
        Write-Host "==> [.NET 11] Running Testcontainers PostgreSQL Integration Tests..." -ForegroundColor Cyan
        dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj -c Release --no-build --nologo
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
${
  includeUi
    ? `
    if ((-not $SkipWeb) -and (Test-Path "src/Web/package.json")) {
        Write-Host "==> [Web] Building React 19 Operations UI..." -ForegroundColor Cyan
        npm --prefix src/Web run build
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
`
    : ""
}
    Write-Host "==> ALL VERIFICATION GATES PASSED." -ForegroundColor Green
}
finally {
    Pop-Location
}
`;
}

export function buildDotnetRootVerifySh({ includeUi }) {
  return `#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT_DIR"

FAST="false"
SKIP_WEB="false"
for arg in "$@"; do
  case "$arg" in
    --fast|-Fast) FAST="true" ;;
    --skip-web|-SkipWeb) SKIP_WEB="true" ;;
  esac
done

echo "==> [.NET 11] Building solution (TreatWarningsAsErrors + SonarAnalyzer)..."
dotnet build ModularMonolith.slnx -c Release --nologo /warnaserror

echo "==> [.NET 11] Running Architecture & Schema-per-Module Guardrails..."
dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj -c Release --no-build --nologo

echo "==> [.NET 11] Running Domain & EventBus Unit Tests..."
dotnet test tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj -c Release --no-build --nologo

if [[ "$FAST" != "true" && -f "tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj" ]]; then
  echo "==> [.NET 11] Running Testcontainers PostgreSQL Integration Tests..."
  dotnet test tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj -c Release --no-build --nologo
fi
${
  includeUi
    ? `
if [[ "$SKIP_WEB" != "true" && -f "src/Web/package.json" ]]; then
  echo "==> [Web] Building React 19 Operations UI..."
  npm --prefix src/Web run build
fi
`
    : ""
}
echo "==> ALL VERIFICATION GATES PASSED."
`;
}
