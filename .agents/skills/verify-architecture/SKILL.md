---
name: verify-architecture
description: >-
  Executes the Software Factory verification gates (zero-warning Roslyn + SonarAnalyzer
  build, Architecture & Schema-per-Module tests (56 in .NET), Unit tests, Testcontainers PostgreSQL
  integration tests, and Web UI build) and diagnoses boundary or schema violations. Use this
  skill before completing any code change or when troubleshooting test/build failures.
---

# Verify Architecture & Quality Gates

## 1. Fast Inner-Loop Gate (no containers; supports all 6 runtimes)

```powershell
# PowerShell (.NET 11 default, or -Runtime <dotnet|rust|go|typescript|python|java|all>)
./scripts/verify.ps1 -Fast -SkipWeb
./scripts/verify.ps1 -Runtime all -Fast -SkipWeb

# Bash
./scripts/verify.sh --fast --skip-web
./scripts/verify.sh --runtime all --fast --skip-web
```

Runs:
1. Zero-warning compiler/linter gate (`dotnet build` + `SonarAnalyzer.CSharp`, `cargo clippy -D warnings`, `go vet`, `tsc --strict`, `ruff`, `javac -Werror`)
2. Module isolation, layer purity, acyclic graph, and SQL `<schema>.<table>` guardrails (`ModularMonolith.ArchitectureTests` + `PolyglotCli.cs -- audit-sql` + native AST/ArchUnit tests)
3. Domain invariant, `Argon2id` test-vector, event bus, outbox and inbox unit tests

## 2. Full Pre-Completion & Black-Box Conformance Gate (Requires Docker)

```powershell
./scripts/verify.ps1
./scripts/verify.ps1 -Runtime all -Conformance
# or: ./scripts/verify.sh --runtime all --conformance
```

Additionally runs:
4. `ModularMonolith.IntegrationTests` (Disposable PostgreSQL 18 via `Testcontainers.PostgreSql`, optionally RabbitMQ with `APP_TEST_EVENT_BUS=RabbitMq`: schema isolation, `/health` & `/ready`, end-to-end Outbox -> event bus -> Inbox sagas, shortage compensation, and concurrent HTTP race proof)
5. `npm run build` in `src/Web` (`tsc -b && vite build`)

## 3. Diagnosing Common Guardrail Failures

| Failing Test | Root Cause & Correct Fix |
| :--- | :--- |
| `Module_ShouldOnlyUseOtherModules_ThroughTheirContracts` | A module used another module's `Domain`, `Features`, `Database`, or root types. Move the shared events/DTOs into `ModularMonolith.Modules.<Producer>.Contracts` (or add a read-only public API interface there). |
| `Contracts_ShouldNotDependOn_AnyModuleInternals` | A `Contracts` type references module internals or EF Core/Npgsql/Dapper/ASP.NET Core. Keep contracts to plain records and interfaces; put implementations in `Features/`. |
| `DomainEntities_ShouldBeSealed_AndHavePrivateParameterlessConstructor` | An `Entity` subclass is missing `sealed` or `private MyEntity() { }`. Add both in `<Module>/Domain/`. |
| `Handlers_And_Validators_ShouldBeInternalAndSealed` | A `*Handler` or `*Validator` in `Features/` was declared `public` or non-sealed. |
| `Endpoints_ShouldBeInternalStaticClasses_InFeatures` | A `*Endpoint` is not an `internal static class` in `Features/` with a `public static void MapEndpoint(IEndpointRouteBuilder app)`. |
| `EveryModuleDbContext_MustMapAllEntitiesAndOutboxInboxToItsOwnedSchemaInSnakeCase` | `modelBuilder.HasDefaultSchema(Schemas.<Module>)` or Outbox/Inbox `ApplyConfiguration` is missing on `<Module>DbContext`, or a table name contains uppercase characters. |
| `ModuleSqlQueries_MustExplicitlyTargetOnlyOwnedSchema...` | A Dapper query omitted `<schema>.` (`FROM products` instead of `FROM catalog.products`) or queried a foreign schema. Rewrite using an integration-event local projection or a `Contracts` public API. |
| `EventBus recorded unexpected dead-letter(s)` | An `IntegrationEventHandler` threw during async processing. Read the exception message included in the failure output and fix the consumer command/query. |
