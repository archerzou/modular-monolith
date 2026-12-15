import { type EventBusOptions, SubscriptionDispatcher } from "./dispatcher.js";
import { EventBusDiagnostics } from "./diagnostics.js";
import type { IEventBus } from "./events.js";
import { InMemoryEventBus } from "./in-memory-event-bus.js";
import { type RabbitMqOptions, RabbitMqEventBus } from "./rabbitmq-event-bus.js";
import { EventBusSubscriptions } from "./subscriptions.js";

export type EventBusTransport = "InMemory" | "RabbitMq";

export interface EventBusConfig extends EventBusOptions {
  readonly transport: EventBusTransport;
  readonly rabbitMq: RabbitMqOptions;
}

export interface EventBusRuntime {
  readonly bus: IEventBus;
  readonly subscriptions: EventBusSubscriptions;
  readonly diagnostics: EventBusDiagnostics;
}

/** Builds the transport selected by EventBus__Transport, sharing one dispatcher. */
export function createEventBus(config: EventBusConfig): EventBusRuntime {
  const subscriptions = new EventBusSubscriptions();
  const dispatcher = new SubscriptionDispatcher(config);
  const bus: IEventBus =
    config.transport === "RabbitMq"
      ? new RabbitMqEventBus(config.rabbitMq, subscriptions, dispatcher)
      : new InMemoryEventBus(subscriptions, dispatcher);
  return { bus, subscriptions, diagnostics: new EventBusDiagnostics(bus, subscriptions, dispatcher) };
}
