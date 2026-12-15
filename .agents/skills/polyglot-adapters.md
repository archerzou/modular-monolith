# Polyglot Language Adapters Reference (`runtimes/*`)

This repository implements the **"Invariant Core + Thin Language Harness"** pattern. When the user targets `.NET 11` (default), work in `src/` and `tests/`. When targeting **Rust**, **Go**, **TypeScript**, **Python**, or **Java 27** (or when keeping all 6 runtimes in lockstep), apply the exact language mapping below while preserving 100% database-schema, bounded-channel, OpenTelemetry, and HTTP API parity.

## 1. Module & Layer Directory Mapping

| Part | `.NET 11` (`src/`) | `Rust` (`runtimes/rust/`) | `Go` (`runtimes/go/`) | `TypeScript` (`runtimes/typescript/`) | `Python` (`runtimes/python/`) | `Java 27` (`runtimes/java/`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Composition Root** | `src/Api` | `crates/modular-monolith-api` | `cmd/modular-monolith-api` | `src/api` | `modular_monolith/api` | `io.modularmonolith.api` |
| **Shared Kernel** | `src/Common/ModularMonolith.Common` | `crates/common-*` | `internal/common/*` | `src/common/*` | `modular_monolith/common/*` | `io.modularmonolith.common.*` |
| **Module Domain** | `src/Api/Modules/<M>/Domain` | `crates/modules/src/<m>/domain` | `internal/modules/<m>/domain` | `src/modules/<m>/domain` | `modular_monolith/modules/<m>/domain` | `io.modularmonolith.modules.<m>.domain` |
| **Contracts: Integration Events** | `src/Api/Modules/<M>/Contracts` | `crates/modules/src/<m>/contracts` | `internal/modules/<m>/contracts` | `src/modules/<m>/contracts` | `modular_monolith/modules/<m>/contracts` | `io.modularmonolith.modules.<m>.contracts` |
| **Contracts: Public API (Sync)** | `src/Api/Modules/<M>/Contracts` | `crates/modules/src/<m>/contracts` | `internal/modules/<m>/contracts` | `src/modules/<m>/contracts` | `modular_monolith/modules/<m>/contracts` | `io.modularmonolith.modules.<m>.contracts` |
| **Features: Use Cases** | `src/Api/Modules/<M>/Features/<Area>/<UseCase>.cs` | `crates/modules/src/<m>/features/<use_case>.rs` | `internal/modules/<m>/features/<use_case>.go` | `src/modules/<m>/features/<use-case>.ts` | `modular_monolith/modules/<m>/features/<use_case>.py` | `io.modularmonolith.modules.<m>.features.<UseCase>` (nested command, handler, event handlers) |
| **Features: Endpoints** | `src/Api/Modules/<M>/Features/<Area>/<UseCase>.cs` (endpoint class) | `crates/modules/src/<m>/features/<use_case>.rs` (axum handler fn) | `internal/modules/<m>/features/<use_case>.go` (`<UseCase>Endpoint` func) | `src/modules/<m>/features/<use-case>.ts` (`register<UseCase>Endpoint`) | `modular_monolith/modules/<m>/features/<use_case>.py` (`register_<use_case>_endpoint`) | `io.modularmonolith.modules.<m>.features.<UseCase>` (nested `<UseCase>Endpoint`) |
| **Database + Module Root** | `src/Api/Modules/<M>/Database` + `<M>Module.cs` | `crates/modules/src/<m>/database` + `<m>/mod.rs` | `internal/modules/<m>/database` + `<m>/module.go` | `src/modules/<m>/database` + `<m>/index.ts` | `modular_monolith/modules/<m>/database` + `<m>/__init__.py` | `io.modularmonolith.modules.<m>.database` + `<M>Module` / `<M>ModuleConfiguration` |
| **Arch & SQL Tests** | `tests/ModularMonolith.ArchitectureTests` | `crates/architecture-tests` | `tests/architecture` | `tests/architecture.test.ts` | `tests/test_architecture.py` | `io.modularmonolith.architecture.*` |

> **Simplified layout (.NET is the source of truth)**: .NET now compiles all modules into the `ModularMonolith.Api` project (folders under `src/Api/Modules/`, next to the host code; the solution is just `ModularMonolith.Api` + `ModularMonolith.Common`), with `Contracts/`, `Domain/`, `Features/` (one file per use case holding the command/query, handler, validator, endpoint, and event handlers), and `Database/` per module, and no handler, repository, or unit-of-work interfaces. Go uses the same shape (`contracts`, `domain`, `features`, `database` packages plus `module.go`, checked by `tests/architecture`). Rust uses one `modular-monolith-modules` crate whose modules are folders (`contracts`, `domain`, `features`, `database` plus a `mod.rs` root holding the `<M>Module` state, router, subscriptions and outbox wiring); handlers take the concrete `<M>Db` for writes and `&PgPool` for reads, and `crates/architecture-tests` checks the module paths. TypeScript uses the same folders (`contracts/`, `domain/`, `features/`, `database/` plus an `index.ts` root that wires the module); each use case is a `<UseCase>CommandHandler`/`<UseCase>QueryHandler` class next to its `register<UseCase>Endpoint` function, write handlers take the concrete `<M>Db`, and `tests/architecture.test.ts` checks the folders, cross-module imports (contracts only) and that the host imports only a module's `index.ts` or `contracts/`. Python uses the same folders as packages (`contracts`, `domain`, `features`, `database` plus the module's `__init__.py`, which builds the module and its router); handlers take the concrete `<X>Repository` and `ModuleDatabase` instead of `Protocol` interfaces, endpoints receive the handler callable they need, and `tests/test_architecture.py` checks the folders, contracts-only cross-module imports, the host boundary and that features/database declare no `Protocol`/`ABC`. Java uses the same packages (`contracts`, `domain`, `features`, `database` plus the module root package holding `<M>Module`, `<M>ModuleConfiguration` and the inbox registrar); each use case is one `features/<UseCase>.java` class with the command, handler, endpoint and event handlers nested inside, endpoints inject the handler beans they need, handlers take the concrete `<X>Repository` and `<M>Db`, and `ArchitectureAndSchemaTests` checks contracts-only cross-module dependencies, the host boundary, no interfaces in features/database, endpoints only in features and SQL only in database.

## 2. Scaffolding & Verification Commands

- **Scaffold a new module in any runtime**:
  ```powershell
  ./scripts/new-module.ps1 -ModuleName Billing -SchemaName billing -Runtime <dotnet|rust|go|typescript|python|java>
  # Bash: ./scripts/new-module.sh Billing billing --runtime <dotnet|rust|go|typescript|python|java>
  ```
- **Run fast inner-loop build + architecture/SQL guardrails + unit tests**:
  ```powershell
  ./scripts/verify.ps1 -Runtime <dotnet|rust|go|typescript|python|java|all> -Fast -SkipWeb
  # Bash: ./scripts/verify.sh --runtime <dotnet|rust|go|typescript|python|java|all> --fast --skip-web
  ```
- **Run full Docker + PostgreSQL 18 black-box conformance verification**:
  ```powershell
  ./scripts/verify.ps1 -Runtime <dotnet|rust|go|typescript|python|java|all> -Conformance
  ```
- **Run Cross-Language Static SQL Schema Auditor (<200ms)**:
  ```sh
  dotnet run scripts/PolyglotCli.cs -- audit-sql --runtime all
  ```
