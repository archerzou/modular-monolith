---
name: observe-telemetry
description: >-
  Queries live OpenTelemetry distributed traces (Tempo TraceQL), structured logs (Loki LogQL),
  and metrics (Prometheus PromQL) from the local Grafana LGTM stack (`grafana/otel-lgtm` on
  http://localhost:3001) via either the Grafana MCP server (`mcp/grafana`) or zero-auth HTTP
  endpoints. Use this skill when debugging cross-module Outbox/Channel/Inbox flows, latency,
  gateway routing, or runtime health.
---

# Observe Live OpenTelemetry Traces, Logs & Metrics (`grafana/otel-lgtm`)

The app streams standard OpenTelemetry (`OTLP gRPC :4317` and `OTLP HTTP :4318`) from **Traefik v3 (`ModularMonolith.Gateway`)** and **all 6 monolith runtimes (`ModularMonolith.Api`)**—including W3C `trace_parent` propagation across `<schema>.outbox_messages`, bounded-channel topic routing, and `<schema>.inbox_message_consumers`—directly into **`grafana/otel-lgtm`** on `http://localhost:3001`.

Any AI coding agent can inspect live telemetry in two ways:

---

## 1. Via the Official Grafana MCP Server (`.mcp.json`)

The repository root includes `.mcp.json` pre-wired to `mcp/grafana` against `http://host.docker.internal:3001` (anonymous local Admin enabled in dev—zero API token setup required).

If your agent runtime loads MCP tools (`search_dashboards`, `query_prometheus`, `query_loki_logs`, Tempo trace tools), call them directly to inspect `ModularMonolith.Gateway` and `ModularMonolith.Api`.

---

## 2. Via Zero-Auth Local HTTP Endpoints (Works in Every Terminal Agent)

When `docker compose up -d` is running, Grafana proxies Tempo (`uid: tempo`), Loki (`uid: loki`), and Prometheus (`uid: prometheus`) on `http://localhost:${GRAFANA_PORT:-3001}` without authentication in local development:

### A. Search Recent Distributed Traces in Tempo (TraceQL)
```sh
# Find the 10 most recent traces across Gateway + Monolith + Outbox/Inbox:
curl -sG "http://localhost:3001/api/datasources/proxy/uid/tempo/api/search" \
  --data-urlencode 'q={resource.service.name=~"ModularMonolith.*"}' \
  --data-urlencode "limit=10"

# Find slow (>250ms) or erroring spans:
curl -sG "http://localhost:3001/api/datasources/proxy/uid/tempo/api/search" \
  --data-urlencode 'q={status=error || duration>250ms}' \
  --data-urlencode "limit=10"
```

### B. Fetch a Complete End-to-End Trace Waterfall by `traceID`
```sh
# Inspect every span from Traefik -> HTTP Endpoint -> Outbox -> Channel -> Inbox -> PostgreSQL:
curl -s "http://localhost:3001/api/datasources/proxy/uid/tempo/api/traces/<TRACE_ID>"
```

### C. Query Structured Logs in Loki (LogQL)
```sh
curl -sG "http://localhost:3001/api/datasources/proxy/uid/loki/loki/api/v1/query_range" \
  --data-urlencode 'query={service_name=~"ModularMonolith.*"}' \
  --data-urlencode "limit=50"
```

### D. Query Runtime & Event-Bus Metrics in Prometheus (PromQL)
```sh
curl -sG "http://localhost:3001/api/datasources/proxy/uid/prometheus/api/v1/query" \
  --data-urlencode 'query=up'
```

### E. Verify Monolith Architecture & Live Channel Subscriptions Directly
```sh
# Inspect active runtime, 5 module schemas, OTLP endpoint, and 13 channel topic queues:
curl -s "http://localhost:5000/api/system/architecture"
```
