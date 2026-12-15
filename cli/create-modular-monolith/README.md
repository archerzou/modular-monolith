# `create-modular-monolith`

```text
     ▄▄█▄▄       █▄ ▄█ ▄▀▀▄ █▀▀▄ █  █ █    ▄▀▀▄ █▀▀▄
  ▄▀▀█████▀▀▄    █ ▀ █ █  █ █  █ █  █ █    █▄▄█ █▄▄▀
  ███▄▄●▄▄███    █   █ ▀▄▄▀ █▄▄▀ ▀▄▄▀ █▄▄▄ █  █ █  █
  ▀████ ████▀    █▄ ▄█ ▄▀▀▄ █▄ █ ▄▀▀▄ █    ▀█▀ ▀▀█▀▀ █  █
     ▀▀ ▀▀       █ ▀ █ █  █ █ ▀█ █  █ █     █    █   █▄▄█
                 █   █ ▀▄▄▀ █  █ ▀▄▄▀ █▄▄▄ ▄█▄   █   █  █
                 SOFTWARE FACTORY · .NET · RUST · GO · TS · PYTHON · JAVA
```

Scaffold a production-grade **Modular Monolith Software Factory** in **`.NET`, `Rust`, `Go`, `TypeScript`, `Python`, or `Java`**—promoted cleanly to your project root with **zero unused runtimes**:

- **Strict Bounded Context Isolation**: every module has `Contracts` (integration events + read-only public API), `Domain`, `Features` (one file per use case) and `Database`, and other modules may only use its `Contracts`. Enforced by native architecture tests (NetArchTest, a Rust test crate, `go/ast`, the TypeScript compiler API, Python `ast`, ArchUnit)
- **PostgreSQL 18 Schema-per-Module** (`0` tables in `public`, static `<schema>.<table>` SQL scanner)
- **Topic Pub/Sub Event Bus**: in-memory bounded channels by default (`System.Threading.Channels`, `tokio::sync::mpsc`, Go `chan`, `BoundedAsyncChannel`, `asyncio.Queue`, `LinkedBlockingQueue`) or RabbitMQ with `--event-bus rabbitmq`, fed by a transactional outbox (`FOR UPDATE SKIP LOCKED`) and consumed through a claim-first idempotent inbox
- **Traefik v3 Strangler-Fig Edge Gateway** (`infra/gateway/`) for zero-downtime module extraction
- **Grafana OpenTelemetry Stack (`grafana/otel-lgtm`)** on `:3001` (`OTLP :4317/:4318`) with **Grafana MCP (`.mcp.json`)** + zero-auth HTTP query skill
- **Universal AI Agent Compatibility** (`AGENTS.md`, `CLAUDE.md`, `.mcp.json`, and `.agents/skills/*/SKILL.md`) — works out of the box with Claude Code, Cursor, Codex, Antigravity, Windsurf, Zed, and OpenCode

## Quickstart

```sh
# Interactive wizard
npx create-modular-monolith@latest

# Or non-interactive with flags
npx create-modular-monolith@latest my-app --runtime rust
npx create-modular-monolith@latest my-app --runtime dotnet --mode skeleton
npx create-modular-monolith@latest my-app --runtime go --auth oidc --oidc-provider keycloak
npx create-modular-monolith@latest my-app --runtime go --auth oidc --oidc-provider clerk --no-ui
npx create-modular-monolith@latest my-app --runtime java --event-bus rabbitmq
```

Also works with `npm create modular-monolith@latest`, `pnpm create modular-monolith`, and `bun create modular-monolith`.

## Options

| Flag | Values | Description |
| :--- | :--- | :--- |
| `-r, --runtime <lang>` | `dotnet`, `rust`, `go`, `typescript`, `python`, `java` | Promotes ONLY the chosen runtime to the project root. |
| `-m, --mode <mode>` | `reference` *(default)*, `skeleton` | `reference` includes all 5 commerce modules; `skeleton` strips down to `Users` + Common Kernel + `DOMAIN_BRIEF.md` for greenfield apps. |
| `--skeleton` | — | Shorthand for `--mode skeleton`. |
| `--auth <mode>` | `local-jwt` *(default)*, `oidc` | Configures built-in `Argon2id` + `HS512` JWT or external OIDC IdP. |
| `--oidc-provider <idp>` | `keycloak` *(local Docker)*, `clerk`, `auth0`, `entra`, `cognito`, `workos`, `supabase`, `zitadel` | When using `--auth oidc`: `keycloak` wires a ready-to-run local Docker Keycloak container + `modular-monolith` realm; all other providers generate pre-filled manual `.env.example` templates. |
| `--event-bus <bus>` | `in-memory` *(default)*, `rabbitmq` | `in-memory` routes integration events through bounded in-process channels. `rabbitmq` adds a RabbitMQ 4.2 container and uses a durable topic exchange with one queue and dead-letter queue per subscription. Either way the outbox (`FOR UPDATE SKIP LOCKED`) and the inbox guarantee at-least-once, idempotent delivery. Switch later with `EVENTBUS_TRANSPORT`. |
| `--ui` / `--no-ui` | — | Include or omit the React 19 + TailwindCSS v4 operations console. |
| `-y, --yes` | — | Skip interactive prompts and accept defaults. |

## Field Guide & Architecture Docs

Visit **[https://modularmonolith.com](https://modularmonolith.com)** for deep-dive guides, runtime comparisons, and architecture blueprints.
