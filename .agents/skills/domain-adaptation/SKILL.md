---
name: domain-adaptation
description: >-
  Adapts or re-targets the Modular Monolith baseline to a brand-new business domain
  (greenfield) or guides modularizing an existing codebase (brownfield) using Bounded Contexts,
  PostgreSQL schema-per-module isolation, and Channels topic pub/sub messaging. Use this skill
  when asked to turn this repository into another product, replace the sample commerce modules,
  or apply this architecture to an external codebase.
---

# Domain Adaptation & Software Factory Bootstrap

Use this runbook to transform this repository into a production modular monolith for any target business domain—in `.NET 11` (`src/`) or any of the 5 drop-in runtimes (`runtimes/{rust,go,typescript,python,java}/`; see [polyglot-adapters.md](../polyglot-adapters.md))—or to transplant its building blocks into an existing codebase.

## Workflow A: Re-Targeting This Baseline to a New Greenfield Domain

1. **Map Bounded Contexts & Schemas**:
   - Complete the domain decomposition matrix in [bounded-context-blueprint.md](./references/bounded-context-blueprint.md) before writing code.
   - Identify **3 to 7 cohesive modules**, each owning a distinct PostgreSQL schema, aggregate roots, and business decisions.
   - Decide whether to retain the built-in `Users` module (`users` schema: Argon2id passwords, JWT, Roles, `IPermissionService`)—most SaaS/enterprise apps keep `Users` and only adjust `Role` and `Permission` constants.

2. **Preserve Core Infrastructure (Do Not Rewrite)**:
   - Keep `src/Common/ModularMonolith.Common` (`Domain`, `EventBus`, `Outbox`, `Inbox`, `Auth`, `Web`), `docker-compose.yml`, `.env.example`, `Directory.Build.props`, `Directory.Packages.props`, and `tests/ModularMonolith.ArchitectureTests` intact.
   - If renaming the root namespace prefix from `ModularMonolith` to `<Product>`:
     1. Rename project folders, `.csproj` files, and `ModularMonolith.slnx` -> `<Product>.slnx`.
     2. Replace `ModularMonolith.` namespace declarations across `src/`, `tests/`, `scripts/`, and `src/Api/Dockerfile`.
     3. Update `.slnx` filename lookup in `ModuleDescriptorCatalog.FindRepositoryRoot()` inside `tests/ModularMonolith.ArchitectureTests`.

3. **Remove Sample Commerce Modules**:
   - Delete `src/Api/Modules/Catalog`, `src/Api/Modules/Inventory`, `src/Api/Modules/Orders`, and `src/Api/Modules/Shipments` (keep `src/Api/Modules/Users` if using built-in auth/RBAC).
   - Remove their `Add*Module` / `Map*Endpoints` calls from `src/Api/Program.cs`, their `MigrateContextAsync` calls and demo seeding from `SystemAndMigrationExtensions.cs`, and their entries in `ModuleDescriptorCatalog.All` and `SchemaPerModuleTests`.

4. **Scaffold & Implement Target Modules**:
   - For each new Bounded Context, follow `../scaffold-module/SKILL.md` (`./scripts/new-module.ps1` or `./scripts/new-module.sh`).
   - Implement aggregates, commands, queries, and endpoints per `../add-vertical-slice/SKILL.md`.
   - Connect cross-module workflows asynchronously over `IEventBus` per `../cross-module-messaging/SKILL.md`.

5. **Adapt Frontend & Documentation**:
   - Update `src/Web/src/api.ts` and `src/Web/src/App.tsx` per `../frontend-feature/SKILL.md`.
   - Update the Module Ownership table in root `AGENTS.md` and `README.md`.

6. **Validate**:
   - Execute `./scripts/verify.ps1` (or `./scripts/verify.sh`) and confirm **0 warnings**, **100% ArchitectureTests green**, and **PostgreSQL IntegrationTests green**.

---

## Workflow B: Applying to an Existing (Brownfield) Codebase

1. **Transplant `Common` Building Blocks**:
   - Copy `src/Common/ModularMonolith.Common` into `src/Common/` and create the host project `src/Api/` with an empty `src/Api/Modules/` folder (modules are folders in the Api project, not separate projects).
2. **Introduce `ArchitectureTests` First**:
   - Add `ArchitectureTests` with `SchemaPerModuleTests` and `ModuleIsolationTests` covering newly extracted modules from day one so legacy coupling cannot creep in.
3. **Strangle One Bounded Context at a Time**:
   - Carve out one cohesive module with its own `DbContext` (`modelBuilder.HasDefaultSchema("<module_schema>")`), migrate its tables out of `public` into `<module_schema>`, replace cross-table SQL joins with `IntegrationEvent` projections or narrow `Contracts` public API lookups, and lock the boundary in `ArchitectureTests`.
