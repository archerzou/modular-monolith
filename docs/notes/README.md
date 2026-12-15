# Study Notes — Modular Monolith

Personal notes on this repo, written from the `README.md`, `AGENTS.md`, the `docs/` folder, the `.agents/skills/` playbooks, the
source code under `src/` and `tests/`, and the website <https://modularmonolith.com> (home, `/start`, `/tour`, `/cli`,
`/guides`, `/runtimes`, `/benchmarks`, `/software-factory`, `/case-studies/module-extraction`).

## Files in this folder

| # | File | What it covers |
| - | ---- | -------------- |
| 1 | [01-getting-started.md](01-getting-started.md) | Prerequisites, creating `.env`, **which variables to fill in**, running with Docker Compose, the demo walkthrough, running pieces locally, troubleshooting |
| 2 | [02-architecture.md](02-architecture.md) | The big picture (with the `architecture.png` system diagram): modules, schemas, event bus, outbox and inbox, gateway, auth, observability, guardrails |
| 3 | [03-code-reading-guide.md](03-code-reading-guide.md) | A step-by-step order for reading the code, following the website's "Trace an order" tour (the four `trace_an_order_0X.png` frames, each explained) |
| 4 | [04-inventory-new-feature.md](04-inventory-new-feature.md) | How to add a feature to Inventory using the repo's own method, with a full worked example |
| 5 | [05-inventory-feature-ideas.md](05-inventory-feature-ideas.md) | Inventory features worth adding, ranked by difficulty, with design notes |
| 6 | [06-website-and-cheatsheet.md](06-website-and-cheatsheet.md) | Website summary (CLI, guides, runtimes, benchmarks) and a command cheat sheet |

## The 30-second version

- **One deployable, five modules**: `Users`, `Catalog`, `Inventory`, `Orders`, `Shipments`. Each module owns one PostgreSQL schema
  with the same name. No tables are allowed in `public`.
- **Each module has four parts**: `Contracts` (the only part other modules may use), `Domain`, `Features` (one file per use
  case), and `Database`.
- **Writes** use hand-written SQL in a transaction with `SELECT ... FOR UPDATE`. **Reads** use Dapper SQL against the module's own
  schema. In .NET, EF Core only defines the schema and the migration.
- **Modules talk asynchronously** through a transactional **outbox**, an **event bus** (in-memory bounded channels, or RabbitMQ),
  and an idempotent **inbox**. The only synchronous call is the read-only `ICatalogPublicApi`.
- **Failures are values**: handlers return `Result` / `Result<T>`, which map to RFC 9457 `ProblemDetails` (400/404/409).
- **Six runtimes** (.NET 11, Rust, Go, TypeScript, Python, Java) implement the same thing. You switch with `APP_RUNTIME=...`.
  The `.NET` code in `src/` is the reference, and these notes focus on it.
- **Guardrails**: architecture tests (56 cases in .NET) fail the build when a module reaches into another module or writes SQL
  against a schema it does not own.

## Recommended path

1. Read `01-getting-started.md` and get the stack running with the demo data.
2. Click through the warehouse demo in the UI (receive a purchase order, place a sales order).
3. Read `02-architecture.md`.
4. Follow `03-code-reading-guide.md` with the code open in Rider.
5. Implement the worked example in `04-inventory-new-feature.md`, then pick something from `05-inventory-feature-ideas.md`.
