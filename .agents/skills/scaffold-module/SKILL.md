---
name: scaffold-module
description: >-
  Scaffolds a new Bounded Context module end-to-end as a folder under src/Api/Modules in the ModularMonolith.Api project
  (Contracts, Domain, Features, Database), isolated PostgreSQL schema, Outbox/Inbox tables,
  API host registration, Dockerfile layer entries, EF Core migration, and ArchitectureTests coverage.
  Use this skill whenever adding a new module to the solution.
---

# Scaffold a New Module End-to-End

## Steps

> **Polyglot Note**: When targeting `rust`, `go`, `typescript`, `python`, or `java` under `runtimes/*`, pass `-Runtime <lang>` (PowerShell) or `--runtime <lang>` (Bash) and consult [polyglot-adapters.md](../polyglot-adapters.md).

1. **Run the Module Scaffolder Script**:
   - Windows / PowerShell:
     `pwsh ./scripts/new-module.ps1 -ModuleName <ModuleName> -SchemaName <schema_name> [-Runtime <dotnet|rust|go|typescript|python|java>]`
   - Linux / macOS / Bash:
     `./scripts/new-module.sh <ModuleName> <schema_name> [--runtime <dotnet|rust|go|typescript|python|java>]`
   - The script creates `src/Api/Modules/<ModuleName>/` with `Contracts/`, `Domain/`, `Features/`, `Database/<ModuleName>DbContext.cs`, `Database/Schemas.cs`, `Permissions.cs`, `Tags.cs`, and `<ModuleName>Module.cs`. No new project is needed: `src/Api/ModularMonolith.Api.csproj` compiles every module folder.
   - If other modules need synchronous read-only lookups into `<ModuleName>`, add an `I<ModuleName>PublicApi` interface and snapshot records in `Contracts/` and implement them in `Features/`.

2. **Register in `ModularMonolith.Api`**:
   - Call `builder.Services.Add<ModuleName>Module(builder.Configuration);` and `app.Map<ModuleName>Endpoints();` in `src/Api/Program.cs`.
   - Add `await MigrateContextAsync<<ModuleName>DbContext>(scope.ServiceProvider, logger);` in `src/Api/Extensions/SystemAndMigrationExtensions.cs`.

3. **Add Use Cases**: follow `../add-vertical-slice/SKILL.md` for each feature (one file per use case in `Features/<Area>/`).

4. **Register Permissions (If Needed)**:
   - Add module permission constants (`<schema>:read`, `<schema>:modify`) to `ModularMonolith.Modules.Users.Domain.Users.Permission` and `RoleConfiguration` in `src/Api/Modules/Users/Database/`, then regenerate the `UsersDbContext` `InitialCreate` migration (see `../database-migrations/SKILL.md`; there is only ever one migration per module).

5. **Generate Initial EF Core Migration**:
   - Build the solution first: `dotnet build ModularMonolith.slnx`
   - Generate the schema-scoped migration:
     `dotnet ef migrations add InitialCreate --project src/Api/ModularMonolith.Api.csproj --startup-project src/Api/ModularMonolith.Api.csproj --context <ModuleName>DbContext --output-dir Modules/<ModuleName>/Database/Migrations --namespace ModularMonolith.Modules.<ModuleName>.Database.Migrations --no-build`
   - This is the module's only migration. Generate the other runtimes' schema files from it with `dotnet run scripts/SyncRuntimeSchemas.cs` (scaffold the module in those runtimes first with `dotnet run scripts/PolyglotCli.cs -- scaffold <ModuleName> --runtime <runtime>`).

6. **Register in Guardrail Tests (Mandatory)**:
   - Add `<ModuleName>` to `ModuleDescriptorCatalog.All` in `tests/ModularMonolith.ArchitectureTests/ArchitectureAndBoundaryTests.cs`.
   - Add `<ModuleName>DbContext` to `SchemaPerModuleTests.EveryModuleDbContext_MustMapAllEntitiesAndOutboxInboxToItsOwnedSchemaInSnakeCase` in `tests/ModularMonolith.ArchitectureTests/SchemaPerModuleTests.cs`.
   - Add `<schema_name>` to `WaitForAsyncProcessingAsync` and `requiredSchemas` in `tests/ModularMonolith.IntegrationTests/PostgresSchemaAndSagaIntegrationTests.cs`.
   - Update the Module Ownership table in root `AGENTS.md`.

## Validation

Run `./scripts/verify.ps1 -Fast -SkipWeb` (or `./scripts/verify.sh --fast --skip-web`) and verify every parameterized test in `ModularMonolith.ArchitectureTests` executes and passes for `<ModuleName>`.
