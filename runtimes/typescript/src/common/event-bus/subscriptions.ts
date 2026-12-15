import { buildTopicName, type IIntegrationEvent, type IIntegrationEventHandler } from "./events.js";

/** One named consumer of one topic. Every transport delivers each event once per subscription. */
export class EventBusSubscription {
  public delivered = 0;
  public retried = 0;
  public deadLettered = 0;

  public constructor(
    public readonly eventTypeName: string,
    public readonly topicName: string,
    public readonly name: string,
    public readonly handler: IIntegrationEventHandler,
  ) {}

  /** Turns a broker message body back into the event, restoring the "...Utc" timestamps. */
  public decode(body: string): IIntegrationEvent {
    return JSON.parse(body, (key, value: unknown) =>
      key.endsWith("Utc") && typeof value === "string" ? new Date(value) : value,
    ) as IIntegrationEvent;
  }
}

/** Collects subscriptions while modules register, then freezes into an O(1) topic routing table. */
export class EventBusSubscriptions {
  private readonly registered: EventBusSubscription[] = [];
  private byTopic: ReadonlyMap<string, readonly EventBusSubscription[]> | null = null;

  public subscribe<TEvent extends IIntegrationEvent>(params: {
    eventTypeName: TEvent["eventTypeName"];
    name: string;
    handler: IIntegrationEventHandler<TEvent>;
  }): void {
    const name = params.name.trim();
    if (!name) {
      throw new Error("Subscription name is required.");
    }
    if (this.byTopic !== null) {
      throw new Error(`Cannot add subscription '${name}' after the event bus started.`);
    }
    if (this.registered.some((s) => s.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`Subscription '${name}' is registered twice.`);
    }
    this.registered.push(
      new EventBusSubscription(
        params.eventTypeName,
        buildTopicName(params.eventTypeName),
        name,
        params.handler as IIntegrationEventHandler,
      ),
    );
  }

  /** Freezes the table and returns every subscription, sorted by topic then name. */
  public all(): readonly EventBusSubscription[] {
    this.freeze();
    return this.registered;
  }

  public forTopic(topicName: string): readonly EventBusSubscription[] {
    this.freeze();
    return this.byTopic?.get(topicName) ?? [];
  }

  public byName(name: string): EventBusSubscription | undefined {
    return this.all().find((s) => s.name === name);
  }

  private freeze(): void {
    if (this.byTopic !== null) {
      return;
    }
    this.registered.sort((a, b) =>
      a.topicName === b.topicName ? a.name.localeCompare(b.name) : a.topicName.localeCompare(b.topicName),
    );
    const routes = new Map<string, EventBusSubscription[]>();
    for (const sub of this.registered) {
      routes.set(sub.topicName, [...(routes.get(sub.topicName) ?? []), sub]);
    }
    this.byTopic = routes;
  }
}
