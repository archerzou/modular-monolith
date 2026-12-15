/** Instrument names. Every runtime emits the same ones as the .NET reference. */
export const MetricNames = {
  httpServerRequestDuration: "http.server.request.duration",
  outboxDispatched: "outbox.dispatched",
  outboxFailed: "outbox.failed",
  eventBusPublished: "eventbus.published",
  eventBusDelivered: "eventbus.delivered",
  eventBusRetried: "eventbus.retried",
  eventBusDeadLettered: "eventbus.dead_lettered",
} as const;

/** OpenTelemetry semantic-convention buckets for http.server.request.duration (seconds). */
export const HTTP_DURATION_BOUNDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10];

const UNITS: Readonly<Record<string, string>> = {
  [MetricNames.httpServerRequestDuration]: "s",
  [MetricNames.outboxDispatched]: "{message}",
  [MetricNames.outboxFailed]: "{message}",
  [MetricNames.eventBusPublished]: "{event}",
  [MetricNames.eventBusDelivered]: "{delivery}",
  [MetricNames.eventBusRetried]: "{delivery}",
  [MetricNames.eventBusDeadLettered]: "{delivery}",
};

export type MetricAttributes = Readonly<Record<string, string>>;

interface CounterPoint {
  readonly attributes: MetricAttributes;
  value: number;
}

interface HistogramPoint {
  readonly attributes: MetricAttributes;
  count: number;
  sum: number;
  readonly buckets: number[];
}

function attributeKey(attributes: MetricAttributes): string {
  return Object.keys(attributes)
    .sort()
    .map((k) => `${k}=${attributes[k]}`)
    .join(";");
}

export function toOtlpAttributes(attributes: Readonly<Record<string, string | number | boolean>>): Array<{ key: string; value: Record<string, unknown> }> {
  return Object.keys(attributes)
    .sort()
    .map((key) => {
      const v = attributes[key];
      const value =
        typeof v === "boolean"
          ? { boolValue: v }
          : typeof v === "number"
            ? Number.isInteger(v)
              ? { intValue: v.toString() }
              : { doubleValue: v }
            : { stringValue: v };
      return { key, value };
    });
}

/** Cumulative counters and histograms, exported as OTLP sums and histograms. */
export class Metrics {
  private readonly startTimeUnixNano = BigInt(Date.now()) * 1_000_000n;
  private readonly counters = new Map<string, Map<string, CounterPoint>>();
  private readonly histograms = new Map<string, Map<string, HistogramPoint>>();
  private recordingEnabled = true;

  /** While false, add and record return at once; an OTLP exporter turns it on for the registry it exports. */
  public setRecording(recording: boolean): void {
    this.recordingEnabled = recording;
  }

  public get recording(): boolean {
    return this.recordingEnabled;
  }

  public add(name: string, delta: number, attributes: MetricAttributes = {}): void {
    if (!this.recordingEnabled) {
      return;
    }
    let points = this.counters.get(name);
    if (!points) {
      points = new Map();
      this.counters.set(name, points);
    }
    const key = attributeKey(attributes);
    const point = points.get(key) ?? { attributes, value: 0 };
    point.value += delta;
    points.set(key, point);
  }

  public record(name: string, value: number, attributes: MetricAttributes = {}): void {
    if (!this.recordingEnabled) {
      return;
    }
    let points = this.histograms.get(name);
    if (!points) {
      points = new Map();
      this.histograms.set(name, points);
    }
    const key = attributeKey(attributes);
    let point = points.get(key);
    if (!point) {
      point = { attributes, count: 0, sum: 0, buckets: new Array<number>(HTTP_DURATION_BOUNDS.length + 1).fill(0) };
      points.set(key, point);
    }
    point.count += 1;
    point.sum += value;
    const found = HTTP_DURATION_BOUNDS.findIndex((bound) => value <= bound);
    const index = found === -1 ? HTTP_DURATION_BOUNDS.length : found;
    point.buckets[index] = (point.buckets[index] ?? 0) + 1;
  }

  /** Renders every instrument as OTLP JSON metrics with cumulative temporality (2). */
  public collect(nowUnixNano: bigint = BigInt(Date.now()) * 1_000_000n): unknown[] {
    const start = this.startTimeUnixNano.toString();
    const time = nowUnixNano.toString();
    const sums = [...this.counters.entries()].map(([name, points]) => ({
      name,
      unit: UNITS[name] ?? "",
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: [...points.values()].map((p) => ({
          attributes: toOtlpAttributes(p.attributes),
          startTimeUnixNano: start,
          timeUnixNano: time,
          asInt: p.value.toString(),
        })),
      },
    }));
    const histograms = [...this.histograms.entries()].map(([name, points]) => ({
      name,
      unit: UNITS[name] ?? "",
      histogram: {
        aggregationTemporality: 2,
        dataPoints: [...points.values()].map((p) => ({
          attributes: toOtlpAttributes(p.attributes),
          startTimeUnixNano: start,
          timeUnixNano: time,
          count: p.count.toString(),
          sum: p.sum,
          bucketCounts: p.buckets.map((c) => c.toString()),
          explicitBounds: HTTP_DURATION_BOUNDS,
        })),
      },
    }));
    return [...sums, ...histograms].sort((a, b) => a.name.localeCompare(b.name));
  }
}

/**
 * The process-wide registry. It records only once an OTLP exporter runs, so a process that exports nothing pays
 * nothing per request, as in .NET, Go and Java.
 */
export const metrics = new Metrics();
metrics.setRecording(false);
