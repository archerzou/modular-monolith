---
name: cross-module-messaging
description: >-
  Wires asynchronous Integration Events across modules using the Transactional Outbox,
  the System.Threading.Channels topic-based publish-subscribe service bus (ModularMonolith.Common.EventBus),
  and idempotent Transactional Inbox handlers—or exposes a synchronous public API in Contracts when strictly
  required. Use this skill whenever two or more modules need to collaborate.
---

# Cross-Module Messaging & Contracts

## Architecture Overview

`ModularMonolith.Common.EventBus` (and its equivalent bounded-channel router in every runtime — see [polyglot-adapters.md](../polyglot-adapters.md)) implements **topic-routed publish-subscribe** over bounded queues:
- Each `IntegrationEvent` CLR type maps to a kebab-case topic (e.g., `OrderStockReservedIntegrationEvent` -> `order-stock-reserved`) in a lock-free `FrozenDictionary`.
- Each subscriber registration gets its **own isolated bounded `Channel`** and consumer loop. Events are **never** broadcast to unsubscribed modules, and a slow/failing subscriber never blocks or re-invokes healthy sibling subscribers.
- With `EventBus__Transport=RabbitMq` the same subscriptions become durable queues bound to the `integration-events` topic exchange. Module code does not change: publish and subscribe exactly as below. See [docs/pluggable-event-bus.md](../../../docs/pluggable-event-bus.md).

## Procedure A: Publish & Subscribe an Asynchronous Integration Event (Default)

1. **Define the Contract (`src/Api/Modules/<Producer>/Contracts/`, namespace `ModularMonolith.Modules.<Producer>.Contracts`)**:
   - Create an immutable `public sealed record <Fact>IntegrationEvent(Guid Id, DateTime OccurredOnUtc, ...) : IntegrationEvent(Id, OccurredOnUtc);` (must end with `IntegrationEvent`).
   - Include sufficient immutable snapshot data (Event-Carried State Transfer) so consumers do not need synchronous callbacks.

2. **Publish from Producer's Outbox (`src/Api/Modules/<Producer>/Features/<Area>/<UseCase>.cs`)**:
   - Raise `<Fact>DomainEvent` inside the producer aggregate, then persist it through the module's `<Module>Db` inside `db.Session.InTransactionAsync(...)`. (`ModuleOutbox<TDbContext>.AddAsync` writes `<producer_schema>.outbox_messages` in the same transaction and pulses `OutboxWakeupSignal` after commit.)
   - Implement `internal sealed class <Fact>DomainEventHandler(IEventBus eventBus) : DomainEventHandler<<Fact>DomainEvent>` calling `await eventBus.PublishAsync(new <Fact>IntegrationEvent(domainEvent.Id, domainEvent.OccurredOnUtc, ...), cancellationToken);`, and register it in `<Producer>Module.cs` with `services.AddScoped<IDomainEventHandler<<Fact>DomainEvent>, <Fact>DomainEventHandler>();`.

3. **Subscribe in Consumer Module(s)**:
   - The consumer may use **only** `ModularMonolith.Modules.<Producer>.Contracts` from the producer (enforced by `Module_ShouldOnlyUseOtherModules_ThroughTheirContracts`).
   - In the consumer's use case file (`src/Api/Modules/<Consumer>/Features/<Area>/<UseCase>.cs`), create `internal sealed class <Fact>IntegrationEventHandler(<UseCase>CommandHandler handler) : IntegrationEventHandler<<Fact>IntegrationEvent>` that maps the event to the command and calls the handler directly. Throw `AppException` if `result.IsFailure` so the EventBus retry/dead-letter policy engages.
   - In `src/Api/Modules/<Consumer>/<Consumer>Module.cs`, register the idempotent Inbox subscription:
     ```csharp
     services.AddIdempotentIntegrationEventHandler<
         <Fact>IntegrationEvent,
         <Fact>IntegrationEventHandler,
         <Consumer>DbContext>("<consumer_schema>.<kebab-topic-name>");
     ```
   - `IdempotentIntegrationEventHandler` wraps execution in a transaction recording `(<consumer_schema>.inbox_messages, <consumer_schema>.inbox_message_consumers)` so retries never double-apply side effects.

## Procedure B: Expose a Synchronous Public API (Exception Only)

Use **only** when a caller must synchronously validate or snapshot read-only state during an HTTP request (e.g., `Orders` checking active SKU prices via `ICatalogPublicApi`):

1. Define `I<Producer>PublicApi` and immutable snapshot records in `src/Api/Modules/<Producer>/Contracts/`. This is the one place an interface is expected: the consumer must not see the producer's internals, so it depends on the contract instead of the implementation.
2. Implement `internal sealed class <Producer>PublicApi` in `src/Api/Modules/<Producer>/Features/` using `.AsNoTracking()` queries and register it in `Add<Producer>Module`.
3. Inject `I<Producer>PublicApi` into the consumer's handler. Never expose domain entities or mutation methods on the public API.

## Validation

1. Run `dotnet test tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj` to confirm modules only depend on each other's `Contracts`.
2. Add an end-to-end test in `tests/ModularMonolith.IntegrationTests` calling `await factory.WaitForAsyncProcessingAsync()` (which automatically verifies 0 unprocessed outbox rows and 0 EventBus dead-letters).
