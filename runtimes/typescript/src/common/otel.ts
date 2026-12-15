import { type LogRecord, type LogSeverity, setLogSink } from "./logger.js";
import { type Metrics, metrics as processMetrics, toOtlpAttributes } from "./metrics.js";
import type { RecordedSpan, SpanExporter } from "./telemetry.js";

const SPAN_KIND_MAP: Readonly<Record<RecordedSpan["kind"], number>> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
};

const STATUS_CODE_MAP: Readonly<Record<RecordedSpan["statusCode"], number>> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

const SEVERITY_NUMBER: Readonly<Record<LogSeverity, number>> = { DEBUG: 5, INFO: 9, WARN: 13, ERROR: 17 };

const SCOPE = { name: "ModularMonolith.Telemetry", version: "1.0.0" };

/**
 * Ships traces, metrics and logs to an OTLP/HTTP collector (/v1/traces, /v1/metrics, /v1/logs) as OTLP JSON.
 * Spans and logs are batched and flushed every 2s; metrics are exported every OTEL_METRIC_EXPORT_INTERVAL.
 */
export class OtlpHttpExporter implements SpanExporter {
  private readonly baseUrl: string;
  private readonly resource: { attributes: unknown[] };
  private readonly spans: RecordedSpan[] = [];
  private readonly logs: LogRecord[] = [];
  private readonly timers: NodeJS.Timeout[] = [];
  private inflight: Promise<void> | null = null;

  public constructor(
    otlpEndpoint: string,
    serviceName: string,
    private readonly metrics: Metrics = processMetrics,
    metricIntervalMs = 60_000,
  ) {
    this.baseUrl = otlpEndpoint.replace(/\/+$/, "").replace(/\/v1\/traces$/, "");
    this.resource = {
      attributes: toOtlpAttributes({ "service.name": serviceName, "telemetry.sdk.language": "nodejs" }),
    };
    this.metrics.setRecording(true);
    const flushTimer = setInterval(() => void this.flush(), 2000);
    const metricTimer = setInterval(() => void this.exportMetrics(), Math.max(100, metricIntervalMs));
    flushTimer.unref();
    metricTimer.unref();
    this.timers.push(flushTimer, metricTimer);
    setLogSink((record) => this.exportLog(record));
  }

  public exportSpan(span: RecordedSpan): void {
    if (this.spans.length >= 2048) {
      this.spans.shift();
    }
    this.spans.push(span);
    if (this.spans.length >= 64) {
      void this.flush();
    }
  }

  public exportLog(record: LogRecord): void {
    if (this.logs.length >= 2048) {
      this.logs.shift();
    }
    this.logs.push(record);
    if (this.logs.length >= 64) {
      void this.flush();
    }
  }

  public async shutdown(): Promise<void> {
    for (const timer of this.timers.splice(0)) {
      clearInterval(timer);
    }
    setLogSink(null);
    await this.flush();
    await this.exportMetrics();
  }

  public async exportMetrics(): Promise<void> {
    const collected = this.metrics.collect();
    if (collected.length === 0) {
      return;
    }
    await this.post("/v1/metrics", {
      resourceMetrics: [{ resource: this.resource, scopeMetrics: [{ scope: SCOPE, metrics: collected }] }],
    });
  }

  /** Sends queued spans and logs. A flush that starts while another runs waits for it, so shutdown loses nothing. */
  public async flush(): Promise<void> {
    while (this.inflight) {
      await this.inflight;
    }
    this.inflight = this.drain();
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private async drain(): Promise<void> {
    while (this.spans.length > 0) {
      const spans = this.spans.splice(0, 256);
      await this.post("/v1/traces", {
        resourceSpans: [{ resource: this.resource, scopeSpans: [{ scope: SCOPE, spans: spans.map(toOtlpSpan) }] }],
      });
    }
    while (this.logs.length > 0) {
      const logs = this.logs.splice(0, 256);
      await this.post("/v1/logs", {
        resourceLogs: [{ resource: this.resource, scopeLogs: [{ scope: SCOPE, logRecords: logs.map(toOtlpLog) }] }],
      });
    }
  }

  private async post(path: string, payload: unknown): Promise<void> {
    try {
      await fetch(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2500),
      });
    } catch {
      // Non-fatal: the collector may be offline in local development.
    }
  }
}

function toOtlpSpan(s: RecordedSpan): unknown {
  return {
    traceId: s.traceId,
    spanId: s.spanId,
    parentSpanId: s.parentSpanId ?? "",
    name: s.name,
    kind: SPAN_KIND_MAP[s.kind],
    startTimeUnixNano: s.startTimeUnixNano.toString(),
    endTimeUnixNano: s.endTimeUnixNano.toString(),
    attributes: toOtlpAttributes(s.attributes),
    status: { code: STATUS_CODE_MAP[s.statusCode], message: s.statusMessage ?? "" },
  };
}

function toOtlpLog(r: LogRecord): unknown {
  return {
    timeUnixNano: r.timeUnixNano.toString(),
    observedTimeUnixNano: r.timeUnixNano.toString(),
    severityNumber: SEVERITY_NUMBER[r.severity],
    severityText: r.severity,
    body: { stringValue: r.message },
    attributes: toOtlpAttributes(r.attributes),
    ...(r.traceId ? { traceId: r.traceId } : {}),
    ...(r.spanId ? { spanId: r.spanId } : {}),
  };
}
