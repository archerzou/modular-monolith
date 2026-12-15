import { setTimeout as delay } from "node:timers/promises";
import amqp, { type Channel, type ChannelModel, type ConfirmChannel, type ConsumeMessage } from "amqplib";
import { runWithSpan } from "../telemetry.js";
import type { SubscriptionDispatcher } from "./dispatcher.js";
import { buildTopicName, type IEventBus, type IIntegrationEvent } from "./events.js";
import type { EventBusSubscription, EventBusSubscriptions } from "./subscriptions.js";
import { logger } from "../logger.js";

export interface RabbitMqOptions {
  readonly connectionString: string;
  readonly exchange: string;
}

/**
 * Publishes to a durable topic exchange (routing key = topic) and consumes one durable queue per
 * subscription. A delivery that exhausts its attempts is nacked into the subscription's dead-letter queue.
 * The prefetch is `consumerConcurrency`: the broker hands a queue that many unacked messages, each one is
 * handled as it arrives and acked on its own once its handler finished.
 */
export class RabbitMqEventBus implements IEventBus {
  public readonly transportName = "rabbitmq";
  private connection: ChannelModel | null = null;
  private publishChannel: ConfirmChannel | null = null;
  private readonly unacked = new Map<string, number>();
  private consumers: { channel: Channel; consumerTag: string }[] = [];
  private supervisor: Promise<void> | null = null;
  private stopping = false;

  public constructor(
    private readonly options: RabbitMqOptions,
    private readonly subscriptions: EventBusSubscriptions,
    private readonly dispatcher: SubscriptionDispatcher,
  ) {}

  private get deadLetterExchange(): string {
    return `${this.options.exchange}.dead-letter`;
  }

  public start(): void {
    this.supervisor ??= this.supervise();
  }

  /** Stops taking new deliveries, lets in-flight handlers ack (bounded), then closes the connection. */
  public async stop(): Promise<void> {
    this.stopping = true;
    for (const { channel, consumerTag } of this.consumers) {
      await channel.cancel(consumerTag).catch(() => undefined);
    }
    const deadline = Date.now() + 5000;
    while ([...this.unacked.values()].some((n) => n > 0) && Date.now() < deadline) {
      await delay(20);
    }
    await this.connection?.close().catch(() => undefined);
    await this.supervisor;
  }

  public async publish<TEvent extends IIntegrationEvent>(event: TEvent): Promise<void> {
    const topicName = buildTopicName(event.eventTypeName);
    this.dispatcher.recordPublished(topicName);
    const channel = await this.waitForPublishChannel(10_000);

    await runWithSpan(
      `publish ${topicName}`,
      "PRODUCER",
      {
        "messaging.system": this.transportName,
        "messaging.destination.name": topicName,
        "messaging.message.id": event.id,
      },
      (ctx) =>
        new Promise<void>((resolve, reject) => {
          // Publisher confirms: the callback fires once the broker has persisted the message.
          channel.publish(
            this.options.exchange,
            topicName,
            Buffer.from(JSON.stringify(event)),
            {
              messageId: event.id,
              type: topicName,
              contentType: "application/json",
              persistent: true,
              timestamp: Math.floor(Date.now() / 1000),
              headers: { traceparent: ctx.traceParent },
            },
            (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()),
          );
        }),
    );
  }

  /** The subscription queue's ready messages plus the ones this process holds unacked. */
  public async pendingCount(subscriptionName: string): Promise<number> {
    const unacked = this.unacked.get(subscriptionName) ?? 0;
    if (this.connection === null || this.publishChannel === null) {
      return unacked;
    }
    try {
      const inspect = await this.connection.createChannel();
      try {
        const queue = await inspect.checkQueue(subscriptionName);
        return unacked + queue.messageCount;
      } finally {
        await inspect.close().catch(() => undefined);
      }
    } catch {
      return unacked;
    }
  }

  private async supervise(): Promise<void> {
    while (!this.stopping) {
      try {
        const connection = await amqp.connect(this.options.connectionString, { clientProperties: { connection_name: "modular-monolith" } });
        const closed = new Promise<void>((resolve) => {
          connection.on("close", () => resolve());
          connection.on("error", () => undefined);
        });
        const publishChannel = await connection.createConfirmChannel();
        // Publish only after every subscription queue exists, so no event is routed to nowhere.
        await this.declareTopology(publishChannel);
        this.connection = connection;
        this.publishChannel = publishChannel;
        for (const sub of this.subscriptions.all()) {
          await this.consume(connection, sub);
        }
        logger.info(`RabbitMQ event bus consuming ${this.subscriptions.all().length} subscriptions on exchange ${this.options.exchange}.`);
        // stop() found no connection to close when it ran while this was still connecting.
        if (this.stopping) {
          await connection.close().catch(() => undefined);
        }
        await closed;
        this.connection = null;
        this.publishChannel = null;
        this.consumers = [];
        if (!this.stopping) {
          logger.warn("RabbitMQ connection closed; reconnecting.");
        }
      } catch (err) {
        logger.warn(`RabbitMQ is unreachable; retrying in 2s: ${err instanceof Error ? err.message : String(err)}`);
        await delay(2000);
      }
    }
  }

  private async declareTopology(channel: ConfirmChannel): Promise<void> {
    await channel.assertExchange(this.options.exchange, "topic", { durable: true });
    await channel.assertExchange(this.deadLetterExchange, "direct", { durable: true });
    for (const sub of this.subscriptions.all()) {
      const deadLetterQueue = `${sub.name}.dead-letter`;
      await channel.assertQueue(deadLetterQueue, { durable: true });
      await channel.bindQueue(deadLetterQueue, this.deadLetterExchange, sub.name);
      await channel.assertQueue(sub.name, {
        durable: true,
        arguments: { "x-dead-letter-exchange": this.deadLetterExchange, "x-dead-letter-routing-key": sub.name },
      });
      await channel.bindQueue(sub.name, this.options.exchange, sub.topicName);
    }
  }

  private async consume(connection: ChannelModel, sub: EventBusSubscription): Promise<void> {
    const channel = await connection.createChannel();
    await channel.prefetch(this.dispatcher.options.consumerConcurrency);
    const { consumerTag } = await channel.consume(sub.name, (msg: ConsumeMessage | null) => {
      if (msg === null) {
        return;
      }
      void this.handle(sub, msg).then((delivered) => {
        try {
          if (delivered) {
            channel.ack(msg);
          } else {
            channel.nack(msg, false, false);
          }
        } catch (err) {
          // The channel closed mid-delivery: the broker redelivers the message, and the inbox skips duplicates.
          logger.warn(`Subscription ${sub.name} could not settle message ${msg.properties.messageId ?? "?"}: ${String(err)}`);
        }
      });
    });
    this.consumers.push({ channel, consumerTag });
  }

  private async handle(sub: EventBusSubscription, msg: ConsumeMessage): Promise<boolean> {
    this.unacked.set(sub.name, (this.unacked.get(sub.name) ?? 0) + 1);
    try {
      let event: IIntegrationEvent;
      try {
        event = sub.decode(msg.content.toString("utf8"));
      } catch (err) {
        logger.error(`Subscription ${sub.name} received an unreadable message; dead-lettered: ${String(err)}`);
        return false;
      }
      const header: unknown = msg.properties.headers?.["traceparent"];
      const traceParent = typeof header === "string" ? header : Buffer.isBuffer(header) ? header.toString("utf8") : null;
      return await this.dispatcher.deliver(sub, event, traceParent, this.transportName);
    } finally {
      this.unacked.set(sub.name, (this.unacked.get(sub.name) ?? 1) - 1);
    }
  }

  private async waitForPublishChannel(timeoutMs: number): Promise<ConfirmChannel> {
    const deadline = Date.now() + timeoutMs;
    while (this.publishChannel === null) {
      if (Date.now() > deadline || this.stopping) {
        throw new Error("RabbitMQ is not connected.");
      }
      await delay(100);
    }
    return this.publishChannel;
  }
}
