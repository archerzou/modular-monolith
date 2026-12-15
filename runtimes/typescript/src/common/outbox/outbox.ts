import { setTimeout as delay } from "node:timers/promises";
import { type DomainEventHandler } from "../kernel.js";
import { getCurrentTraceParent, runWithSpan } from "../telemetry.js";
import type { Entity, IDomainEvent } from "../domain/index.js";
import type { PgPool, PgPoolClient, SchemaTransactionContext } from "../database.js";
import { logger } from "../logger.js";
import { MetricNames, metrics } from "../metrics.js";

const VALID_SCHEMA_REGEX = /^[a-z][a-z0-9_]*$/;

/**
 * Wakes a module's outbox workers. A commit pulses it, which wakes one idle worker, never all of them.
 * While any worker is idle one shared timer wakes one of them per fallback interval, so the idle polling
 * of a module stays at one claim per interval however many workers it has.
 */
export class OutboxWakeupSignal {
  private pendingPulse = false;
  private readonly idleWorkers: (() => void)[] = [];
  private fallbackTimer: NodeJS.Timeout | null = null;

  /** Wakes one idle worker; with none idle the pulse is kept for the next worker that goes idle. */
  public pulse(): void {
    if (!this.wakeOne()) {
      this.pendingPulse = true;
    }
  }

  /** Wakes one idle worker if there is one. Unlike a pulse it is not kept when every worker is busy. */
  public wakeOne(): boolean {
    const wake = this.idleWorkers.shift();
    if (wake === undefined) {
      return false;
    }
    if (this.idleWorkers.length === 0 && this.fallbackTimer !== null) {
      clearTimeout(this.fallbackTimer);
      this.fallbackTimer = null;
    }
    wake();
    return true;
  }

  public async waitForSignalOrTimeout(fallbackMs: number): Promise<void> {
    if (this.pendingPulse) {
      this.pendingPulse = false;
      return;
    }

    await new Promise<void>((resolve) => {
      this.idleWorkers.push(resolve);
      this.armFallback(fallbackMs);
    });
  }

  private armFallback(fallbackMs: number): void {
    if (this.fallbackTimer !== null) {
      return;
    }
    this.fallbackTimer = setTimeout(() => {
      this.fallbackTimer = null;
      this.wakeOne();
      if (this.idleWorkers.length > 0) {
        this.armFallback(fallbackMs);
      }
    }, fallbackMs);
    this.fallbackTimer.unref();
  }
}

export class OutboxActivityTracker {
  private inFlightBatches = 0;

  public get isBusy(): boolean {
    return this.inFlightBatches > 0;
  }

  public enterBatch(): void {
    this.inFlightBatches += 1;
  }

  public exitBatch(): void {
    this.inFlightBatches -= 1;
  }
}

const WIRE_VERSION = ".v1";

/** "Orders.OrderPlacedDomainEvent" -> "OrderPlacedDomainEvent.v1": the only type name the outbox accepts. */
export function outboxWireName(eventType: string): string {
  return (eventType.split(".").at(-1) ?? eventType) + WIRE_VERSION;
}

export type DomainEventDeserializer = (payload: Record<string, unknown>) => IDomainEvent;

export class OutboxSerializerRegistry {
  private readonly deserializers = new Map<string, DomainEventDeserializer>();

  public register(eventType: string, deserializer: DomainEventDeserializer): void {
    this.deserializers.set(outboxWireName(eventType), deserializer);
  }

  public deserialize(wireName: string, rawContent: unknown): IDomainEvent {
    const deserializer = this.deserializers.get(wireName);
    if (!deserializer) {
      throw new Error(`Unsupported outbox event type '${wireName}'.`);
    }
    const parsed =
      typeof rawContent === "string" ? (JSON.parse(rawContent) as Record<string, unknown>) : (rawContent as Record<string, unknown>);
    return deserializer(parsed);
  }
}

export async function insertOutboxMessages(
  tx: SchemaTransactionContext,
  schemaName: string,
  entities: readonly Entity[],
  wakeupSignal: OutboxWakeupSignal,
): Promise<number> {
  if (!VALID_SCHEMA_REGEX.test(schemaName)) {
    throw new Error(`Invalid schema name '${schemaName}'.`);
  }

  const events: IDomainEvent[] = [];
  for (const entity of entities) {
    const pulled = entity.pullDomainEvents();
    for (const ev of pulled) {
      events.push(ev);
    }
  }

  if (events.length === 0) {
    return 0;
  }

  const traceParent = getCurrentTraceParent();
  for (const ev of events) {
    await tx.client.query(
      `INSERT INTO ${schemaName}.outbox_messages (id, type, content, trace_parent, occurred_on_utc)
       VALUES ($1, $2, $3::jsonb, $4, $5)`,
      [ev.id, outboxWireName(ev.eventType), JSON.stringify(ev), traceParent, ev.occurredOnUtc],
    );
  }

  tx.onAfterCommit(() => {
    wakeupSignal.pulse();
  });

  return events.length;
}

interface OutboxRow {
  readonly id: string;
  readonly type: string;
  readonly content: unknown;
  readonly trace_parent: string | null;
  readonly attempt_count: number;
}

export interface OutboxOptions {
  readonly maxAttempts: number;
  readonly retryDelaySeconds: number;
  /** Processed outbox rows and inbox records older than this are deleted; zero or less keeps them. */
  readonly retentionDays?: number;
}

/**
 * Outbox workers per module in this process. A worker keeps its connection for a whole batch while the
 * handlers it waits for need connections of their own, so the claimed batches of all modules together may
 * take at most half of the pool.
 */
export function effectiveOutboxWorkers(configured: number, poolMax: number, moduleCount: number): number {
  const poolLimit = Math.max(1, Math.floor(poolMax / (2 * Math.max(1, moduleCount))));
  return Math.min(Math.max(1, Math.floor(configured)), poolLimit);
}

const RETENTION_BATCH_SIZE = 1000;
const RETENTION_INTERVAL_MS = 60 * 60 * 1000;

/** Deletes one batch of expired processed messages and their consumer rows, returning the count. */
function purgeSql(messages: string, consumers: string, foreignKey: string): string {
  return `WITH expired AS (
      DELETE FROM ${messages}
      WHERE id IN (
        SELECT id FROM ${messages}
        WHERE processed_on_utc < now() - make_interval(days => $1)
        ORDER BY processed_on_utc
        LIMIT ${RETENTION_BATCH_SIZE})
      RETURNING id
    ), consumers AS (
      DELETE FROM ${consumers} WHERE ${foreignKey} IN (SELECT id FROM expired)
    )
    SELECT COUNT(*)::int AS deleted FROM expired`;
}

/**
 * Dispatches one module's outbox messages to its domain event handlers. A failing message is retried
 * up to maxAttempts times, retryDelaySeconds apart; after that it stays in the table as a dead letter.
 * `start(workers)` runs that many workers side by side; each claims its own batch on its own connection.
 */
export class ModuleOutboxProcessor {
  private static readonly BATCH_SIZE = 25;
  private static readonly FALLBACK_POLL_MS = 2000;

  private readonly pool: PgPool;
  private readonly schemaName: string;
  private readonly contextName: string;
  private readonly signal: OutboxWakeupSignal;
  private readonly serializer: OutboxSerializerRegistry;
  private readonly activityTracker: OutboxActivityTracker;
  private readonly options: OutboxOptions;
  private readonly handlersByEventType: ReadonlyMap<string, readonly DomainEventHandler[]>;
  private loops: Promise<void>[] = [];
  private nextPurge = 0;
  private stopping = false;

  public constructor(params: {
    pool: PgPool;
    schemaName: string;
    contextName: string;
    signal: OutboxWakeupSignal;
    serializer: OutboxSerializerRegistry;
    activityTracker: OutboxActivityTracker;
    handlers: readonly DomainEventHandler[];
    options: OutboxOptions;
  }) {
    if (!VALID_SCHEMA_REGEX.test(params.schemaName)) {
      throw new Error(`Invalid schema name '${params.schemaName}'.`);
    }
    this.pool = params.pool;
    this.schemaName = params.schemaName;
    this.contextName = params.contextName;
    this.signal = params.signal;
    this.serializer = params.serializer;
    this.activityTracker = params.activityTracker;
    this.options = params.options;

    const grouped = new Map<string, DomainEventHandler[]>();
    for (const h of params.handlers) {
      grouped.set(h.eventType, [...(grouped.get(h.eventType) ?? []), h]);
    }
    this.handlersByEventType = grouped;
  }

  public start(workers = 1): void {
    if (this.loops.length > 0) {
      return;
    }
    this.stopping = false;
    for (let i = 0; i < Math.max(1, workers); i += 1) {
      this.loops.push(this.runLoop());
    }
  }

  public async stop(): Promise<void> {
    this.stopping = true;
    for (let i = 0; i < this.loops.length; i += 1) {
      this.signal.pulse();
    }
    await Promise.allSettled(this.loops);
    this.loops = [];
  }

  private async runLoop(): Promise<void> {
    await delay(50);
    while (!this.stopping) {
      try {
        await this.processPending();
      } catch (err) {
        logger.error(`Outbox processing failed for ${this.contextName}: ${err instanceof Error ? err.message : String(err)}`);
      }
      // The workers share the purge schedule: whichever comes by first when it is due runs it.
      if (Date.now() >= this.nextPurge) {
        this.nextPurge = Date.now() + RETENTION_INTERVAL_MS;
        try {
          const purged = await this.purgeExpired();
          if (purged > 0) {
            logger.info(`Purged ${purged} expired outbox and inbox messages for ${this.contextName}`);
          }
        } catch (err) {
          logger.error(`Purging expired messages failed for ${this.contextName}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (this.stopping) {
        break;
      }
      await this.signal.waitForSignalOrTimeout(ModuleOutboxProcessor.FALLBACK_POLL_MS);
    }
  }

  /** Deletes processed outbox messages and inbox records older than `retentionDays`, in batches. */
  public async purgeExpired(): Promise<number> {
    const retentionDays = this.options.retentionDays ?? 0;
    if (retentionDays <= 0) {
      return 0;
    }
    let purged = 0;
    for (const sql of [
      purgeSql(`${this.schemaName}.outbox_messages`, `${this.schemaName}.outbox_message_consumers`, "outbox_message_id"),
      purgeSql(`${this.schemaName}.inbox_messages`, `${this.schemaName}.inbox_message_consumers`, "inbox_message_id"),
    ]) {
      for (;;) {
        const res = await this.pool.query<{ deleted: number }>(sql, [retentionDays]);
        const deleted = Number(res.rows[0]?.deleted ?? 0);
        purged += deleted;
        if (deleted < RETENTION_BATCH_SIZE) {
          break;
        }
      }
    }
    return purged;
  }

  /**
   * Dispatches batches until one comes back short: nothing else was due when it was claimed. Messages written
   * meanwhile pulse the wakeup signal, so the loop comes straight back without a poll that finds nothing.
   */
  public async processPending(): Promise<void> {
    while (!this.stopping && (await this.processBatch()) === ModuleOutboxProcessor.BATCH_SIZE) {
      // keep draining
    }
  }

  /** Claims and dispatches one batch; returns how many messages it claimed. */
  public async processBatch(): Promise<number> {
    const client = await this.pool.connect();
    this.activityTracker.enterBatch();
    try {
      await client.query("BEGIN");
      // Several instances can poll together: SKIP LOCKED hands each one a disjoint batch.
      const res = await client.query<OutboxRow>(
        `SELECT id, type, content, trace_parent, attempt_count
         FROM ${this.schemaName}.outbox_messages
         WHERE processed_on_utc IS NULL
           AND attempt_count < $2
           AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now())
         ORDER BY occurred_on_utc
         LIMIT $1
         FOR UPDATE SKIP LOCKED`,
        [ModuleOutboxProcessor.BATCH_SIZE, this.options.maxAttempts],
      );
      // A full batch means more is probably waiting: one more idle worker joins before this one dispatches.
      if (res.rows.length === ModuleOutboxProcessor.BATCH_SIZE) {
        this.signal.wakeOne();
      }

      for (const row of res.rows) {
        let errorMessage: string | null = null;
        try {
          await this.dispatch(client, row);
        } catch (err) {
          errorMessage = (err instanceof Error ? err.message : String(err)).slice(0, 1900);
        }

        if (errorMessage === null) {
          metrics.add(MetricNames.outboxDispatched, 1, { context: this.contextName });
          await client.query(
            `UPDATE ${this.schemaName}.outbox_messages
             SET processed_on_utc = now(), error = NULL, next_attempt_on_utc = NULL
             WHERE id = $1`,
            [row.id],
          );
        } else {
          metrics.add(MetricNames.outboxFailed, 1, { context: this.contextName });
          this.logFailure(row, errorMessage);
          await client.query(
            `UPDATE ${this.schemaName}.outbox_messages
             SET attempt_count = attempt_count + 1, error = $2, next_attempt_on_utc = now() + make_interval(secs => $3)
             WHERE id = $1`,
            [row.id, errorMessage, this.options.retryDelaySeconds],
          );
        }
      }

      await client.query("COMMIT");
      return res.rows.length;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
      this.activityTracker.exitBatch();
    }
  }

  private async dispatch(client: PgPoolClient, row: OutboxRow): Promise<void> {
    await runWithSpan(
      `outbox.dispatch ${this.contextName}`,
      "PRODUCER",
      {
        "messaging.outbox.context": this.contextName,
        "messaging.message.id": row.id,
        "messaging.domain_event.type": row.type,
      },
      async () => {
        const domainEvent = this.serializer.deserialize(row.type, row.content);
        const handlers = this.handlersByEventType.get(domainEvent.eventType) ?? [];
        // A retried message skips the handlers that already ran; a first attempt has none recorded.
        const alreadyHandled = new Set<string>();
        if (row.attempt_count > 0) {
          const done = await client.query<{ name: string }>(
            `SELECT name FROM ${this.schemaName}.outbox_message_consumers WHERE outbox_message_id = $1`,
            [row.id],
          );
          for (const r of done.rows) {
            alreadyHandled.add(r.name);
          }
        }

        for (const handler of handlers) {
          if (alreadyHandled.has(handler.handlerName)) {
            continue;
          }
          await handler.handle(domainEvent);
          await client.query(
            `INSERT INTO ${this.schemaName}.outbox_message_consumers (outbox_message_id, name)
             VALUES ($1, $2)
             ON CONFLICT (outbox_message_id, name) DO NOTHING`,
            [row.id, handler.handlerName],
          );
        }
      },
      row.trace_parent,
    );
  }

  private logFailure(row: OutboxRow, errorMessage: string): void {
    const attempt = row.attempt_count + 1;
    if (attempt >= this.options.maxAttempts) {
      logger.error(`Outbox message ${row.id} (${row.type}) in ${this.contextName} exhausted ${attempt} attempts and stays parked: ${errorMessage}`);
      return;
    }
    logger.warn(`Outbox message ${row.id} (${row.type}) in ${this.contextName} failed attempt ${attempt}; retrying in ${this.options.retryDelaySeconds}s: ${errorMessage}`);
  }
}
