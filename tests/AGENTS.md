# Testing & Verification Rules (`tests/`)

## Test Suites

1. **`ModularMonolith.ArchitectureTests`** (Sub-second, zero Docker required):
   - `ModuleIsolationTests`: Verifies every type in the `ModularMonolith.Api` assembly belongs to a module namespace (`ModularMonolith.Modules.<Module>`) or the host (`ModularMonolith.Api.*`, `Program`), host code only uses a module's root and `Contracts`, modules only use each other through `ModularMonolith.Modules.<Module>.Contracts`, `Contracts` stay free of module internals and frameworks, and the `.csproj` graph is acyclic with no production project referencing `ModularMonolith.Api` (the composition root).
   - `LayerDependencyTests`: Verifies `Domain` purity (no `Features`, `Database`, `Contracts`, EF Core, Dapper, Npgsql, FluentValidation, or ASP.NET Core) and that `Database` never depends on `Features` or HTTP.
   - `CodingConventionsAndDddTests`: Enforces `sealed` entities with `private` parameterless constructors, `*DomainEvent` in `Domain` / `*IntegrationEvent` in `Contracts`, `internal sealed` handlers and validators, and `internal static` `*Endpoint` classes in `Features`.
   - `SchemaPerModuleTests`: Inspects every `DbContext` model offline to prove 100% of entities (including Outbox/Inbox/join tables) map to the module's owned `snake_case` schema (never `public`), and scans all SQL string literals for cross-schema or unqualified table references.
2. **`ModularMonolith.UnitTests`**:
   - Fast tests for domain aggregate state machines and `ModularMonolith.Common.EventBus` (`InMemoryEventBusTests` verifying topic-only routing, subscriber failure isolation, retry backoff, dead letters and replay, rejection of an unknown transport, and `EventBus__ConsumerConcurrency`: N deliveries of one subscription inside the handler at once, each publish completing with its own delivery, and strict publish order at 1).
   - `OutboxWorkerCountTests` covers the `Outbox__Workers` pool guard (`min(configured, max(1, floor(poolMax / (2 * modules))))`).
3. **`ModularMonolith.IntegrationTests`**:
   - Real PostgreSQL 18 integration tests via `Testcontainers.PostgreSql` and `WebApplicationFactory<Program>`. Set `APP_TEST_EVENT_BUS=RabbitMq` to run the whole suite over a RabbitMQ container instead of the in-memory bus.
   - `ParallelOutboxTests` runs the real outbox workers, in-memory bus and inbox of a one-table test module: 200 messages dispatched exactly once by 4 workers with at least two in flight, and outbox order kept with `Outbox__Workers=1` and `EventBus__ConsumerConcurrency=1`. `RabbitMqEventBusTests` covers prefetch and concurrent handling on one queue.
   - `OutOfOrderProjectionTests` runs integration event handlers directly in the orders a parallel saga can produce: `product-discontinued` before `product-published` (the stock item is provisioned already discontinued, with the same opening stock and movement), and the Users events of one customer swapped or repeated (the newest profile stays). It starts the host without the demo seed, so the demo SKUs with opening stock are free.
   - Tests of concurrent handling use gates and latches with a timeout (a handler waits until the test or another delivery releases it), never a sleep that guesses.
   - Synchronize async Outbox -> event bus -> Inbox flows with `await factory.WaitForAsyncProcessingAsync()` — never use arbitrary `Task.Delay` sleeps.
   - Contended domain invariants (e.g., last-unit stock reservation) require concurrent HTTP race tests proving database lock correctness.

## Guardrail Policy

- **Never** weaken, skip, or delete an architecture or schema test to force a build green. Fix the violating dependency or schema mapping in `src/`.
- Whenever a new module is added, register it in `ModuleDescriptorCatalog.All` and `SchemaPerModuleTests` so all parameterized theories cover it automatically.
