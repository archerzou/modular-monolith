# Event Bus — In-Memory Bounded Channels or RabbitMQ

Modules never depend on a transport. Every bounded context publishes integration events through the common `IEventBus` seam, fed by its own transactional outbox, and consumes them idempotently through its own inbox. Every runtime ships two implementations of that seam and picks one at startup from `EventBus__Transport`:

| `EventBus__Transport` | Implementation | When to use it |
| :--- | :--- | :--- |
| `InMemory` *(default)* | Per-subscription bounded channels inside the process | One process, no extra infrastructure. |
| `RabbitMq` | Durable topic exchange + one durable queue per subscription | Several replicas, or a module extracted behind the gateway. |

Any other value fails fast at startup. `GET /api/system/architecture` reports the active transport as `in-memory` or `rabbitmq`.

```
Domain aggregate raises a domain event
  └─> <schema>.outbox_messages            (same transaction as the aggregate, W3C trace_parent stored)
        └─> outbox worker                 (claims rows with FOR UPDATE SKIP LOCKED, retries with backoff)
              └─> IEventBus.Publish(<topic>)
                    ├─ InMemory: O(1) topic → subscriptions lookup, one bounded channel per subscription
                    └─ RabbitMq: topic exchange "integration-events", routing key = topic, publisher confirms
                          └─> subscription handler    (bounded in-process retries, then dead letter)
                                └─> <schema>.inbox_message_consumers   (claim-first INSERT … ON CONFLICT DO NOTHING)
```

---

## 1. Outbox: at-least-once publishing

- Rows are claimed with `SELECT … FOR UPDATE SKIP LOCKED` inside a transaction, so any number of workers or replicas can poll the same schema without double-publishing a row.
- Only rows with `attempt_count < Outbox__MaxAttempts` (default `10`) and `next_attempt_on_utc` due are claimed. A failure increments `attempt_count` and schedules the next attempt `Outbox__RetryDelaySeconds` (default `30`) later. A row that reaches the limit stays in the table, unprocessed, as a dead letter you can inspect with SQL.
- Only versioned wire types (`<Event>.v1`) are dispatched. An unknown or unversioned type is parked the same way instead of crashing the worker.
- Each module runs `Outbox__Workers` workers per process (default `4`). A commit wakes one idle worker, a worker that claims a full batch of 25 wakes one more, and one worker per module also polls every 2 seconds, so idle workers add no database load. Each worker dispatches its own batch in claim order.
- A worker holds its connection for the whole batch while the handlers it waits for need connections of their own, so the effective number is `min(Outbox__Workers, max(1, floor(poolMax / (2 × modules))))`. With the default pool of 64 connections and 5 modules that allows 6. A TypeScript or Python worker process (`Server__Workers` > 1) has a share of the pool and gets fewer, down to 1. The runtime logs the effective number at startup when it differs.

## 2. Inbox: exactly-once handling per subscription

The handler's transaction first runs `INSERT INTO <schema>.inbox_message_consumers (inbox_message_id, name) VALUES (…) ON CONFLICT DO NOTHING`, then the handler's own writes, then commits.

- The primary key is the lock. A concurrent duplicate blocks on that key until the first transaction finishes.
- If the first commits, the duplicate inserts nothing and skips. If it rolls back, the duplicate claims the message and runs.
- There is no read-then-write race and no advisory lock, and it works the same for both transports. A redelivery from RabbitMQ after a crash between commit and ack is absorbed here.

### Ordering

Each subscription handles up to `EventBus__ConsumerConcurrency` deliveries at the same time (default `4`), on both transports. Together with several outbox workers this means events are **not** handled in the order they were raised, not even inside one process. That is the same guarantee several replicas give, and handlers are written for it: they take the aggregate's row lock or the per-order advisory lock, guard on the aggregate's state, and keep a tombstone for "cancelled before it existed" (`inventory.cancelled_orders`, `shipments.cancelled_orders`).

The projections that used to depend on order are written for it too:

- **Order status.** `shipment-fulfilment-started` and `shipment-delivered` also apply to an order that is still `PendingStock`, and a `shipment-dispatched` that arrives after `shipment-delivered` keeps the order `Delivered` and only adds the carrier and tracking code.
- **Discontinued stock.** `product-discontinued` always records a tombstone in `inventory.discontinued_products`, and `product-published` provisions the stock item already discontinued when the tombstone is there. Both run under a per-product advisory lock, so they see each other whichever commits first.
- **Customer names in Orders.** `user-registered` and `user-profile-updated` run the same upsert, which only replaces a profile with one whose event is not older (`orders.customers.profile_updated_at_utc`). The profile-updated event carries the email, so it can create the customer when it is handled first. Event timestamps come from the host clock, taken under the user's row lock.

Set `Outbox__Workers=1` and `EventBus__ConsumerConcurrency=1` to handle every module's events strictly in order inside one process, at the cost of a saga that processes one event at a time.

## 3. In-memory transport

Every runtime uses the same O(1) frozen topic → subscription table with one bounded channel per subscription, so a slow subscriber never blocks its siblings:

| Runtime | Bounded channel primitive |
| :--- | :--- |
| `.NET 11` | `System.Threading.Channels.Channel.CreateBounded<T>` |
| `Rust` | `tokio::sync::mpsc::channel(capacity)` |
| `Go 1.27` | `make(chan envelope, capacity)` |
| `TypeScript` (Node 26) | `BoundedAsyncChannel<Envelope>(capacity)` |
| `Python 3.15` | `asyncio.Queue(maxsize=capacity)` |
| `Java 27` | `LinkedBlockingQueue<Envelope>(capacity)` on virtual threads |

Each channel is read by `EventBus__ConsumerConcurrency` consumers, and a publish still completes only after every subscriber handled that event.

Settings: `EventBus__ChannelCapacity` (default `1024`), `EventBus__ConsumerConcurrency` (default `4`), `EventBus__MaxDeliveryAttempts` (default `3`), `EventBus__InitialRetryDelayMs` (default `75`, doubled per attempt). A delivery that exhausts its attempts goes to the dead-letter list at `GET /api/system/event-bus/dead-letters` (`system:read`) and can be replayed with `POST /api/system/event-bus/dead-letters/{id}/replay` (`system:manage`).

## 4. RabbitMQ transport

The topology is identical in every runtime, so a module extracted into a separate process in another language keeps consuming the same queues:

| Concept | RabbitMQ object |
| :--- | :--- |
| Topic (`order-placed`) | Routing key on the durable topic exchange `integration-events` |
| Subscription (`inventory.order-placed`) | Durable queue of the same name, bound to its topic |
| Dead letter | Queue `<subscription>.dead-letter`, bound to the direct exchange `integration-events.dead-letter` |
| Message | camelCase JSON body, `message_id` = event id, `type` = topic, persistent, `traceparent` header |

- Publishing waits for the broker's publisher confirm, so the outbox marks a row processed only once RabbitMQ has it.
- Consumers run with prefetch `EventBus__ConsumerConcurrency` (default `4`), handle that many deliveries of a queue at the same time and ack each one only after its inbox transaction commits. After `EventBus__MaxDeliveryAttempts` failed in-process attempts the message is rejected into its dead-letter queue.
- The process also records each dead letter in the same list as the in-memory bus, so `GET /api/system/event-bus/dead-letters` and the replay endpoint work for both transports. A replay runs the subscription handler again (through the inbox, so it stays idempotent). The message also stays in its RabbitMQ dead-letter queue for inspection.

Settings: `EventBus__RabbitMq__ConnectionString` (default `amqp://guest:guest@localhost:5672/`, an empty vhost means `/`).

### Running it locally

```sh
cp .env.example .env
# in .env: EVENTBUS_TRANSPORT=RabbitMq
docker compose --profile rabbitmq up -d --build
```

The `rabbitmq` profile starts `rabbitmq:4.2-management-alpine` (management UI on `http://localhost:15672`, `guest` / `guest`), and the API waits for it to be healthy. Without the profile the API starts without it, which is what the `InMemory` default wants.

Projects generated with `npx create-modular-monolith --event-bus rabbitmq` get the broker in their Compose file and CI workflow from the start.

### Testing both transports

The conformance suite runs against either transport:

```sh
APP_CONFORMANCE_RUNTIMES=go APP_CONFORMANCE_EVENT_BUS=rabbitmq dotnet test tests/ModularMonolith.ConformanceTests
```

Each runtime's integration tests use `APP_TEST_EVENT_BUS=rabbitmq` and `APP_TEST_RABBITMQ_URL` to run against a broker.

## 5. Adding another broker

Kafka, Azure Service Bus, NATS or SNS/SQS fit the same seam: implement `IEventBus` next to the RabbitMQ implementation in your runtime's common event bus package and reuse its subscription dispatcher, which already handles retries, dead letters, metrics and trace propagation. Map topics and subscriptions the same way:

| Concept | Kafka | Azure Service Bus | SNS + SQS | NATS JetStream |
| :--- | :--- | :--- | :--- | :--- |
| Topic `order-placed` | Topic `order-placed` | Topic `order-placed` | SNS topic | Subject `integration-events.order-placed` |
| Subscription `inventory.order-placed` | Consumer group | Topic subscription | Dedicated SQS queue | Durable consumer |

The outbox and inbox stay unchanged whatever the broker.
