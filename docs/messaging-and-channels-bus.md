# In-Memory Event Bus: Topic Pub/Sub over Bounded Channels

This page covers the default `InMemory` transport in the .NET runtime. For both transports, the outbox and inbox rules, and RabbitMQ, see [pluggable-event-bus.md](./pluggable-event-bus.md). The other five runtimes implement the same design with their own bounded queue (see the table there).

## Why topic pub/sub instead of broadcast fan-out?

Naive in-memory buses either:
1. Push every event into a **single shared channel**, so one slow consumer stalls unrelated modules and retries are coupled across subscribers, or
2. **Broadcast** every event to every module's queue, wasting allocations, wakeups and inbox checks on events a module never subscribed to.

`InMemoryEventBus` (`src/Common/ModularMonolith.Common/EventBus`) sits behind `IEventBus` and routes each topic only to the subscriptions for it:

```mermaid
sequenceDiagram
    participant Cmd as Orders command handler
    participant DB as PostgreSQL (orders.outbox_messages)
    participant Outbox as ModuleOutboxProcessor<OrdersDbContext>
    participant Bus as InMemoryEventBus
    participant SubInv as Channel: inventory.order-cancelled
    participant SubShp as Channel: shipments.order-cancelled

    Cmd->>DB: Commit Order.Cancel + outbox row (1 tx)
    Cmd--)Outbox: Pulse OutboxWakeupSignal on commit
    Outbox->>DB: Claim due rows (FOR UPDATE SKIP LOCKED)
    Outbox->>Bus: PublishAsync(OrderCancelledIntegrationEvent)
    Note over Bus: Frozen lookup of the event type's subscriptions<br/>Users and Catalog subscribe to nothing here: 0 writes
    Bus->>SubInv: WriteAsync(delivery)
    Bus->>SubShp: WriteAsync(delivery)
    par Independent consumers
        SubInv->>SubInv: Claim inbox -> release stock
    and
        SubShp->>SubShp: Claim inbox -> cancel pending shipment
    end
    Bus-->>Outbox: All subscriptions handled (or one dead-lettered)
    Outbox->>DB: Mark processed, or schedule a retry
```

## Key properties

- **Frozen topic routing**: `EventBusSubscriptions` builds a `FrozenDictionary<Type, ImmutableArray<EventBusSubscription>>` at startup. Publishing an event with no subscribers writes to no channel.
- **One bounded channel per subscription**: Each subscription (`<consumer_schema>.<topic>`, such as `inventory.order-placed`) has its own `Channel.CreateBounded<Delivery>` (`BoundedChannelFullMode.Wait`) read by `EventBus__ConsumerConcurrency` consumer loops (default `4`). A slow subscriber fills only its own channel, and the publisher waits instead of dropping events. Capacity is `EventBus__ChannelCapacity` (default `1024`).
- **Retries and dead letters per subscription**: `SubscriptionDispatcher` retries a failing handler up to `EventBus__MaxDeliveryAttempts` (default `3`), starting at `EventBus__InitialRetryDelayMs` (default `75`) and doubling. Only the failing subscription is retried. After the last attempt the delivery goes to the dead-letter list (`GET /api/system/event-bus/dead-letters`, replay with `POST /api/system/event-bus/dead-letters/{id}/replay`).
- **The outbox waits for delivery**: `PublishAsync` returns only after every subscription has handled the event. If one dead-letters, it throws, and the outbox row stays pending for a later attempt (`Outbox__RetryDelaySeconds`, up to `Outbox__MaxAttempts`). Subscriptions that already succeeded skip the redelivery through their inbox.
- **Transactional outbox with wakeup**: `ModuleOutbox<TDbContext>` writes domain events and the W3C `trace_parent` in the same transaction as the aggregate change (through the request's `DbSession`) and pulses `OutboxWakeupSignal<TDbContext>` after commit. Each module runs `Outbox__Workers` workers (default `4`): a pulse wakes one idle worker, a full batch wakes one more, and one of them also polls every 2 seconds for crash recovery. Events are not handled in the order they were raised, so handlers lock the aggregate and guard on its state.
- **Claim-first inbox**: `IdempotentIntegrationEventHandler` first runs `INSERT INTO <consumer_schema>.inbox_message_consumers ... ON CONFLICT DO NOTHING` inside the handler's transaction. A duplicate inserts nothing and skips.
- **Transport replaceability**: Modules depend only on `IEventBus` and `IntegrationEventHandler<T>`. Setting `EventBus__Transport=RabbitMq` swaps in `RabbitMqEventBus` with no module changes.
