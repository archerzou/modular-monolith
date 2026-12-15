import { setTimeout as delay } from "node:timers/promises";
import { newUuid } from "../domain/index.js";
import { runWithSpan } from "../telemetry.js";
import type { IIntegrationEvent } from "./events.js";
import type { EventBusSubscription } from "./subscriptions.js";
import { logger } from "../logger.js";
import { MetricNames, metrics } from "../metrics.js";

export interface EventBusOptions {
  readonly channelCapacity: number;
  readonly maxDeliveryAttempts: number;
  readonly initialRetryDelayMs: number;
  /** Deliveries of one subscription handled at the same time (EventBus__ConsumerConcurrency). */
  readonly consumerConcurrency: number;
}

export const DEFAULT_EVENT_BUS_OPTIONS: EventBusOptions = {
  channelCapacity: 1024,
  maxDeliveryAttempts: 3,
  initialRetryDelayMs: 75,
  consumerConcurrency: 4,
};

export interface DeadLetterItem {
  readonly id: string;
  readonly eventId: string;
  readonly topicName: string;
  readonly subscriptionName: string;
  readonly errorMessage: string;
  readonly attempts: number;
  readonly failedAtUtc: string;
}

interface StoredDeadLetter {
  readonly item: DeadLetterItem;
  readonly subscription: EventBusSubscription;
  readonly event: IIntegrationEvent;
}

/**
 * Runs one subscription's handler for one event, for every transport: retries with exponential
 * backoff, consumer spans, delivery counters and the dead-letter list.
 */
export class SubscriptionDispatcher {
  public readonly options: EventBusOptions;
  public inFlight = 0;
  public published = 0;
  private readonly deadLetters = new Map<string, StoredDeadLetter>();

  public constructor(options: Partial<EventBusOptions> = {}) {
    this.options = {
      channelCapacity: options.channelCapacity ?? DEFAULT_EVENT_BUS_OPTIONS.channelCapacity,
      maxDeliveryAttempts: Math.max(1, options.maxDeliveryAttempts ?? DEFAULT_EVENT_BUS_OPTIONS.maxDeliveryAttempts),
      initialRetryDelayMs: Math.max(0, options.initialRetryDelayMs ?? DEFAULT_EVENT_BUS_OPTIONS.initialRetryDelayMs),
      consumerConcurrency: Math.max(1, Math.floor(options.consumerConcurrency ?? DEFAULT_EVENT_BUS_OPTIONS.consumerConcurrency)),
    };
  }

  /** Resolves true once the handler succeeds, or false after the last attempt is dead-lettered. */
  /** Counts a publish for the architecture endpoint and the eventbus.published metric. */
  public recordPublished(topicName: string): void {
    this.published += 1;
    metrics.add(MetricNames.eventBusPublished, 1, { topic: topicName });
  }

  private count(name: string, subscription: { readonly topicName: string; readonly name: string }): void {
    metrics.add(name, 1, { topic: subscription.topicName, subscription: subscription.name });
  }

  public async deliver(
    subscription: EventBusSubscription,
    event: IIntegrationEvent,
    traceParent: string | null,
    transportName: string,
  ): Promise<boolean> {
    this.inFlight += 1;
    try {
      return await this.deliverWithRetry(subscription, event, traceParent, transportName);
    } finally {
      this.inFlight -= 1;
    }
  }

  public deadLetterList(): DeadLetterItem[] {
    return [...this.deadLetters.values()].map((d) => d.item);
  }

  public async replay(deadLetterId: string, transportName: string): Promise<boolean> {
    const stored = [...this.deadLetters.values()].find((d) => d.item.id.toLowerCase() === deadLetterId.toLowerCase());
    if (!stored) {
      return false;
    }
    await this.deliver(stored.subscription, stored.event, null, transportName);
    return true;
  }

  private async deliverWithRetry(
    subscription: EventBusSubscription,
    event: IIntegrationEvent,
    traceParent: string | null,
    transportName: string,
  ): Promise<boolean> {
    const key = `${subscription.name}:${event.id}`;
    const maxAttempts = this.options.maxDeliveryAttempts;
    for (let attempt = 1; ; attempt += 1) {
      try {
        await runWithSpan(
          `process ${subscription.name}`,
          "CONSUMER",
          {
            "messaging.system": transportName,
            "messaging.destination.name": subscription.topicName,
            "messaging.consumer.group.name": subscription.name,
            "messaging.message.id": event.id,
            "messaging.delivery.attempt": attempt,
          },
          () => subscription.handler.handle(event),
          traceParent,
        );
        this.deadLetters.delete(key);
        subscription.delivered += 1;
        this.count(MetricNames.eventBusDelivered, subscription);
        return true;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (attempt >= maxAttempts) {
          logger.error(`Subscription ${subscription.name} exhausted ${attempt} attempts for event ${event.id}; dead-lettered: ${message}`);
          this.recordDeadLetter(key, subscription, event, attempt, message);
          subscription.deadLettered += 1;
          this.count(MetricNames.eventBusDeadLettered, subscription);
          return false;
        }
        const backoffMs = this.options.initialRetryDelayMs * (1 << (attempt - 1));
        logger.warn(`Subscription ${subscription.name} failed event ${event.id} on attempt ${attempt}/${maxAttempts}; retrying in ${backoffMs}ms: ${message}`);
        subscription.retried += 1;
        this.count(MetricNames.eventBusRetried, subscription);
        await delay(backoffMs);
      }
    }
  }

  private recordDeadLetter(
    key: string,
    subscription: EventBusSubscription,
    event: IIntegrationEvent,
    attempts: number,
    errorMessage: string,
  ): void {
    // A redelivery that fails again keeps the existing id, so it stays stable for replay.
    const id = this.deadLetters.get(key)?.item.id ?? newUuid();
    this.deadLetters.set(key, {
      item: {
        id,
        eventId: event.id,
        topicName: subscription.topicName,
        subscriptionName: subscription.name,
        errorMessage,
        attempts,
        failedAtUtc: new Date().toISOString(),
      },
      subscription,
      event,
    });
  }
}
