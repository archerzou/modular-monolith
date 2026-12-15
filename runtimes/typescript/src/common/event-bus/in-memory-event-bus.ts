import { runWithSpan } from "../telemetry.js";
import { BoundedAsyncChannel } from "./bounded-channel.js";
import type { SubscriptionDispatcher } from "./dispatcher.js";
import { buildTopicName, type IEventBus, type IIntegrationEvent } from "./events.js";
import type { EventBusSubscription, EventBusSubscriptions } from "./subscriptions.js";

interface Envelope {
  readonly event: IIntegrationEvent;
  readonly traceParent: string;
  readonly receipt: (delivered: boolean) => void;
}

/**
 * Routes each event in O(1) to one bounded channel per subscription. Publish resolves only after
 * every subscriber handled the event, and rejects if any dead-lettered it, so the outbox keeps the
 * row and retries it later. One reader per channel hands the deliveries to at most
 * `consumerConcurrency` handlers at a time.
 */
export class InMemoryEventBus implements IEventBus {
  public readonly transportName = "in-memory";
  private channels: Map<string, BoundedAsyncChannel<Envelope>> | null = null;
  private loops: Promise<void>[] = [];

  public constructor(
    private readonly subscriptions: EventBusSubscriptions,
    private readonly dispatcher: SubscriptionDispatcher,
  ) {}

  public start(): void {
    if (this.channels !== null) {
      return;
    }
    this.channels = new Map();
    for (const sub of this.subscriptions.all()) {
      const channel = new BoundedAsyncChannel<Envelope>(this.dispatcher.options.channelCapacity);
      this.channels.set(sub.name, channel);
      this.loops.push(this.consume(sub, channel));
    }
  }

  public async stop(): Promise<void> {
    for (const channel of this.channels?.values() ?? []) {
      channel.close();
    }
    await Promise.allSettled(this.loops);
  }

  public async publish<TEvent extends IIntegrationEvent>(event: TEvent): Promise<void> {
    const channels = this.channels;
    if (channels === null) {
      throw new Error("The event bus has not started.");
    }
    const topicName = buildTopicName(event.eventTypeName);
    this.dispatcher.recordPublished(topicName);
    const subscriptions = this.subscriptions.forTopic(topicName);
    if (subscriptions.length === 0) {
      return;
    }

    const results = await runWithSpan(
      `publish ${topicName}`,
      "PRODUCER",
      {
        "messaging.system": this.transportName,
        "messaging.destination.name": topicName,
        "messaging.message.id": event.id,
      },
      (ctx) =>
        Promise.all(
          subscriptions.map(
            (sub) =>
              new Promise<boolean>((resolve, reject) => {
                channels.get(sub.name)!.write({ event, traceParent: ctx.traceParent, receipt: resolve }).catch(reject);
              }),
          ),
        ),
    );
    const failed = results.filter((delivered) => !delivered).length;
    if (failed > 0) {
      throw new Error(`${failed} subscriber(s) of ${topicName} dead-lettered event ${event.id}.`);
    }
  }

  public async pendingCount(subscriptionName: string): Promise<number> {
    return this.channels?.get(subscriptionName)?.pendingCount ?? 0;
  }

  private async consume(sub: EventBusSubscription, channel: BoundedAsyncChannel<Envelope>): Promise<void> {
    const running = new Set<Promise<void>>();
    for await (const envelope of channel) {
      const delivery = this.handle(sub, envelope).finally(() => running.delete(delivery));
      running.add(delivery);
      // Takes the next envelope off the channel only when a handler slot is free, so back-pressure stays.
      if (running.size >= this.dispatcher.options.consumerConcurrency) {
        await Promise.race(running);
      }
    }
    await Promise.all(running);
  }

  private async handle(sub: EventBusSubscription, envelope: Envelope): Promise<void> {
    envelope.receipt(await this.dispatcher.deliver(sub, envelope.event, envelope.traceParent, this.transportName));
  }
}
