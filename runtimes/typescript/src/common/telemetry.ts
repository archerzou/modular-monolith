import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

export interface TraceContext {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly traceFlags: string;
  readonly traceParent: string;
}

export interface RecordedSpan {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly kind: "SERVER" | "INTERNAL" | "PRODUCER" | "CONSUMER" | "CLIENT";
  readonly startTimeUnixNano: bigint;
  readonly endTimeUnixNano: bigint;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  readonly statusCode: "UNSET" | "OK" | "ERROR";
  readonly statusMessage?: string;
}

export interface SpanExporter {
  exportSpan(span: RecordedSpan): void;
  shutdown(): Promise<void>;
}

class NoopSpanExporter implements SpanExporter {
  public exportSpan(_span: RecordedSpan): void {
    // No-op when OTLP endpoint is not configured
  }

  public async shutdown(): Promise<void> {
    // No-op
  }
}

const traceStorage = new AsyncLocalStorage<TraceContext>();
const noopExporter = new NoopSpanExporter();
let activeExporter: SpanExporter = noopExporter;

export function setSpanExporter(exporter: SpanExporter): void {
  activeExporter = exporter;
}

export function getSpanExporter(): SpanExporter {
  return activeExporter;
}

const TRACEPARENT_REGEX = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

export function parseTraceParent(headerValue: string | null | undefined): {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
} | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  const match = TRACEPARENT_REGEX.exec(trimmed);
  if (!match) {
    return null;
  }
  const traceId = match[1]?.toLowerCase() ?? "";
  const parentSpanId = match[2]?.toLowerCase() ?? "";
  const traceFlags = match[3]?.toLowerCase() ?? "01";
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) {
    return null;
  }
  return { traceId, parentSpanId, traceFlags };
}

export function createTraceContext(incomingTraceParent?: string | null): TraceContext {
  const parsed = parseTraceParent(incomingTraceParent);
  const traceId = parsed ? parsed.traceId : randomBytes(16).toString("hex");
  const spanId = randomBytes(8).toString("hex");
  const parentSpanId = parsed ? parsed.parentSpanId : null;
  const traceFlags = parsed ? parsed.traceFlags : "01";
  return {
    traceId,
    spanId,
    parentSpanId,
    traceFlags,
    traceParent: `00-${traceId}-${spanId}-${traceFlags}`,
  };
}

export function createChildTraceContext(parent?: TraceContext | null): TraceContext {
  const base = parent ?? traceStorage.getStore() ?? null;
  if (!base) {
    return createTraceContext(null);
  }
  const spanId = randomBytes(8).toString("hex");
  return {
    traceId: base.traceId,
    spanId,
    parentSpanId: base.spanId,
    traceFlags: base.traceFlags,
    traceParent: `00-${base.traceId}-${spanId}-${base.traceFlags}`,
  };
}

export function getCurrentTraceContext(): TraceContext | undefined {
  return traceStorage.getStore();
}

export function getCurrentTraceParent(): string | null {
  return traceStorage.getStore()?.traceParent ?? null;
}

export async function runWithSpan<T>(
  name: string,
  kind: RecordedSpan["kind"],
  attributes: Record<string, string | number | boolean>,
  fn: (ctx: TraceContext) => Promise<T>,
  explicitParentTraceParent?: string | null,
): Promise<T> {
  const ctx =
    explicitParentTraceParent !== undefined
      ? createTraceContext(explicitParentTraceParent)
      : createChildTraceContext(traceStorage.getStore());
  if (activeExporter === noopExporter) {
    // Nothing exports spans: only the trace context is kept, so traceparent still propagates to the outbox.
    return traceStorage.run(ctx, () => fn(ctx));
  }
  const startNano = BigInt(Date.now()) * 1_000_000n;

  return traceStorage.run(ctx, async () => {
    try {
      const result = await fn(ctx);
      const endNano = BigInt(Date.now()) * 1_000_000n;
      activeExporter.exportSpan({
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        parentSpanId: ctx.parentSpanId,
        name,
        kind,
        startTimeUnixNano: startNano,
        endTimeUnixNano: endNano >= startNano ? endNano : startNano,
        attributes,
        statusCode: "OK",
      });
      return result;
    } catch (err) {
      const endNano = BigInt(Date.now()) * 1_000_000n;
      const message = err instanceof Error ? err.message : String(err);
      activeExporter.exportSpan({
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        parentSpanId: ctx.parentSpanId,
        name,
        kind,
        startTimeUnixNano: startNano,
        endTimeUnixNano: endNano >= startNano ? endNano : startNano,
        attributes,
        statusCode: "ERROR",
        statusMessage: message,
      });
      throw err;
    }
  });
}
