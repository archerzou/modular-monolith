# Agentic Software Factory Guide

This repository is designed so AI coding agents (Google Antigravity, Claude Code, Cursor, Codex, GitHub Copilot) can build features, add modules, or re-target the entire repository to a new domain with deterministic guardrails.

## 1. Context Architecture (Progressive Disclosure)

Instead of dumping thousands of lines into a single prompt file:
1. **Always-On Guardrails (`AGENTS.md`)**:
   - Root [AGENTS.md](../AGENTS.md) defines the 6 Golden Rules, the Module/Schema Ownership table, and the **Skills Routing Table**.
   - Directory-scoped rules ([src/Api/Modules/AGENTS.md](../src/Api/Modules/AGENTS.md), [tests/AGENTS.md](../tests/AGENTS.md), [src/Web/AGENTS.md](../src/Web/AGENTS.md)) inject concise layer-specific constraints only when an agent works in those paths.
2. **On-Demand Procedural Skills (`.agents/skills/*/SKILL.md`)**:
   - Agents load only the runbook and templates needed for the current task, from nine skills: `domain-adaptation`, `scaffold-module`, `add-vertical-slice`, `cross-module-messaging`, `configure-auth-idp`, `database-migrations`, `verify-architecture`, `observe-telemetry`, `frontend-feature`. `.agents/skills/polyglot-adapters.md` maps each one onto the Rust, Go, TypeScript, Python and Java runtimes.
3. **Executable Automation (`scripts/`)**:
   - `scripts/new-module.ps1` & `scripts/new-module.sh` scaffold a new module folder (`Contracts`, `Domain`, `Features`, `Database`). For .NET that is `src/Api/Modules/<Module>/` in the `ModularMonolith.Api` project, with its `DbContext`, permissions and module registration; for the other runtimes (`--runtime`) it creates the folders and the schema constant.
   - `scripts/verify.ps1` & `scripts/verify.sh` give agents a single command to validate compilation (`TreatWarningsAsErrors`), `SonarAnalyzer.CSharp`, the architecture & schema tests (56 test cases in .NET, plus each runtime's own suite with `--runtime`), unit tests, PostgreSQL integration tests, and Vite production bundling.

## 2. Example Agent Prompts

### Add a Feature Slice Inside an Existing Module
> *"Add a `SetWarehouseReorderThreshold` command and `PUT /api/inventory/stock/{productId}/threshold` endpoint in the Inventory module, expose it in the Inventory tab of `src/Web`, and verify all quality gates."*

### Add a Brand-New Bounded Context Module
> *"Use the `scaffold-module` skill to add a `Billing` module (`billing` schema) that subscribes to `OrderStockReservedIntegrationEvent` to issue an invoice and `OrderCancelledIntegrationEvent` to void unpaid invoices. Include EF Core migrations, architecture test registration, and PostgreSQL integration tests."*

### Re-Target the Baseline to a New Product Domain
> *"Use the `domain-adaptation` skill to transform this baseline into `PulseClinic`, a multi-clinic Healthcare Scheduling & Billing SaaS with modules `Users`, `Clinics`, `Appointments`, and `Billing`. Preserve `ModularMonolith.Common`, the event bus with its outbox and inbox, schema-per-module guardrails, Docker Compose setup, and adapt the React + TailwindCSS UI."*

## 3. Compatibility Across Coding Agents

- **Antigravity / Codex / Open Agent Skills**: Discovers `AGENTS.md` and `.agents/skills/*/SKILL.md` natively.
- **Claude Code**: The root `CLAUDE.md` is one line, `@AGENTS.md`. If you want Claude Code to list the skills as its own, symlink `.claude/skills` -> `.agents/skills`.
- **Cursor / Windsurf / Copilot**: Reads `AGENTS.md` natively from the repository root and subdirectories.
