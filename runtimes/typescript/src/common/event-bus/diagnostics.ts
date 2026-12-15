import { setTimeout as delay } from "node:timers/promises";
import type { DeadLetterItem, SubscriptionDispatcher } from "./dispatcher.js";
import type { IEventBus } from "./events.js";
import type { EventBusSubscriptions } from "./subscriptions.js";

export interface TopicSubscriptionTelemetry {
  readonly topicName: string;
  readonly eventTypeName: string;
  readonly subscriptionName: string;
  readonly handlerTypeName: string;
  readonly pendingMessages: number;
  readonly deliveredCount: number;
  readonly retriedCount: number;
  readonly deadLetteredCount: number;
}

/** The anonymous-safe view: counters and subscriptions, no error text. */
export interface EventBusSnapshot {
  readonly transport: string;
  readonly totalPublished: number;
  readonly totalDelivered: number;
  readonly totalRetried: number;
  readonly totalDeadLettered: number;
  readonly activeInFlight: number;
  readonly subscriptions: readonly TopicSubscriptionTelemetry[];
}

/** Reads the dispatcher and the selected transport for the system endpoints and tests. */
export class EventBusDiagnostics {
  public constructor(
    private readonly bus: IEventBus,
    private readonly subscriptions: EventBusSubscriptions,
    private readonly dispatcher: SubscriptionDispatcher,
  ) {}

  public get transportName(): string {
    return this.bus.transportName;
  }

  public async getSnapshot(): Promise<EventBusSnapshot> {
    const rows: TopicSubscriptionTelemetry[] = [];
    for (const sub of this.subscriptions.all()) {
      rows.push({
        topicName: sub.topicName,
        eventTypeName: sub.eventTypeName,
        subscriptionName: sub.name,
        handlerTypeName: sub.handler.handlerTypeName,
        pendingMessages: await this.bus.pendingCount(sub.name),
        deliveredCount: sub.delivered,
        retriedCount: sub.retried,
        deadLetteredCount: sub.deadLettered,
      });
    }
    const sum = (pick: (r: TopicSubscriptionTelemetry) => number): number => rows.reduce((acc, r) => acc + pick(r), 0);
    return {
      transport: this.bus.transportName,
      totalPublished: this.dispatcher.published,
      totalDelivered: sum((r) => r.deliveredCount),
      totalRetried: sum((r) => r.retriedCount),
      totalDeadLettered: sum((r) => r.deadLetteredCount),
      activeInFlight: this.dispatcher.inFlight,
      subscriptions: rows,
    };
  }

  /** Dead-lettered deliveries, newest first. */
  public getDeadLetters(): DeadLetterItem[] {
    return this.dispatcher.deadLetterList().sort((a, b) => b.failedAtUtc.localeCompare(a.failedAtUtc));
  }

  /** Runs the dead-lettered delivery's handler again in this process. */
  public replayDeadLetter(deadLetterId: string): Promise<boolean> {
    return this.dispatcher.replay(deadLetterId, this.bus.transportName);
  }

  public async waitForIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(10, timeoutMs);
    while (Date.now() < deadline) {
      if (await this.isIdle()) {
        await delay(20);
        if (await this.isIdle()) {
          return true;
        }
      }
      await delay(15);
    }
    return false;
  }

  private async isIdle(): Promise<boolean> {
    if (this.dispatcher.inFlight > 0) {
      return false;
    }
    for (const sub of this.subscriptions.all()) {
      if ((await this.bus.pendingCount(sub.name)) > 0) {
        return false;
      }
    }
    return true;
  }
}
