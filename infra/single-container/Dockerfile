# ==============================================================================
# Single "app" container: .NET API + Traefik v3 gateway + nginx-served React UI
# PostgreSQL and Grafana LGTM stay separate (see docker-compose.single.yml).
#
#   :80   nginx  -> React UI, proxies /api, /ping, /health, /ready to Traefik
#   :8080 Traefik -> per-module strangler-fig routes (infra/gateway/dynamic/routes.yml)
#   127.0.0.1:8081  ModularMonolith.Api (.NET runtime only)
# ==============================================================================

# ---------- 1. Build the .NET API (musl, ReadyToRun) ----------
FROM mcr.microsoft.com/dotnet/sdk:11.0-alpine AS api-build
WORKDIR /src

COPY global.json Directory.Build.props Directory.Packages.props .editorconfig ./
COPY src/Api/ModularMonolith.Api.csproj src/Api/
COPY src/Common/ModularMonolith.Common/ModularMonolith.Common.csproj src/Common/ModularMonolith.Common/
RUN dotnet restore src/Api/ModularMonolith.Api.csproj --use-current-runtime -p:PublishReadyToRun=true

COPY src/Common/ src/Common/
COPY src/Api/ src/Api/
ARG RUN_ANALYZERS=true
RUN dotnet publish src/Api/ModularMonolith.Api.csproj -c Release --no-restore --use-current-runtime --self-contained false \
    -p:PublishReadyToRun=true -p:RunAnalyzers=${RUN_ANALYZERS} -o /app/publish

# ---------- 2. Build the React UI ----------
FROM node:26-alpine AS web-build
WORKDIR /app
COPY src/Web/package.json src/Web/package-lock.json ./
RUN npm ci
COPY src/Web/ ./
ARG VITE_API_BASE_URL=""
ENV VITE_API_BASE_URL=$VITE_API_BASE_URL
ARG VITE_OIDC_CLIENT_ID=modular-monolith-web
ARG VITE_OIDC_SCOPE="openid profile email"
ARG VITE_OIDC_RESOURCE=""
RUN npm run build

# ---------- 3. Final image ----------
FROM mcr.microsoft.com/dotnet/aspnet:11.0-alpine AS final

# bash: supervisor script (wait -n) · tini: PID 1 / signal forwarding · su-exec: drop root for API and Traefik
RUN apk add --no-cache bash nginx su-exec tini \
    && mkdir -p /run/nginx \
    && ln -sf /dev/stdout /var/log/nginx/access.log \
    && ln -sf /dev/stderr /var/log/nginx/error.log

COPY --from=traefik:v3.8 /usr/local/bin/traefik /usr/local/bin/traefik
COPY infra/single-container/traefik.yml /etc/traefik/traefik.yml
COPY infra/gateway/dynamic/routes.yml /etc/traefik/dynamic/routes.yml
COPY infra/single-container/nginx.conf /etc/nginx/http.d/default.conf
COPY --from=web-build /app/dist /usr/share/nginx/html
COPY --from=api-build /app/publish /app/api
COPY --chmod=755 infra/single-container/start.sh /usr/local/bin/start.sh
# Guard against CRLF line endings when the repo is checked out on Windows.
RUN sed -i 's/\r$//' /usr/local/bin/start.sh /etc/nginx/http.d/default.conf

# The API only listens on loopback; everything outside reaches it through Traefik.
# Per-module upstreams default to the in-container API. Point one elsewhere to extract that module.
ENV ASPNETCORE_URLS=http://127.0.0.1:8081 \
    ASPNETCORE_HTTP_PORTS= \
    USERS_UPSTREAM=http://127.0.0.1:8081 \
    CATALOG_UPSTREAM=http://127.0.0.1:8081 \
    INVENTORY_UPSTREAM=http://127.0.0.1:8081 \
    ORDERS_UPSTREAM=http://127.0.0.1:8081 \
    SHIPMENTS_UPSTREAM=http://127.0.0.1:8081 \
    SYSTEM_UPSTREAM=http://127.0.0.1:8081

EXPOSE 80 8080

HEALTHCHECK --interval=10s --timeout=3s --start-period=40s --retries=5 \
    CMD wget -qO- http://127.0.0.1:8080/ready > /dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/start.sh"]
