export interface IIntegrationEvent {
  readonly id: string;
  readonly eventTypeName: string;
  readonly occurredOnUtc: Date;
}

export interface IIntegrationEventHandler<TEvent extends IIntegrationEvent = IIntegrationEvent> {
  readonly handlerTypeName: string;
  handle(event: TEvent): Promise<void>;
}

/**
 * Publishes integration events to topic subscriptions. Two transports implement it:
 * InMemoryEventBus (bounded in-process channels) and RabbitMqEventBus (durable broker queues).
 */
export interface IEventBus {
  readonly transportName: string;
  publish<TEvent extends IIntegrationEvent>(event: TEvent): Promise<void>;
  pendingCount(subscriptionName: string): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

/** "OrderStockReservedIntegrationEvent" -> "order-stock-reserved". */
export function buildTopicName(eventTypeName: string): string {
  const suffix = "IntegrationEvent";
  let raw = eventTypeName.trim();
  if (raw.endsWith(suffix) && raw.length > suffix.length) {
    raw = raw.slice(0, raw.length - suffix.length);
  }
  return raw.replace(/(?<!^)([A-Z])/g, "-$1").toLowerCase();
}
