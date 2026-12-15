import { getCurrentTraceContext } from "./telemetry.js";

export type LogSeverity = "DEBUG" | "INFO" | "WARN" | "ERROR";

export interface LogRecord {
  readonly timeUnixNano: bigint;
  readonly severity: LogSeverity;
  readonly message: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly traceId: string | null;
  readonly spanId: string | null;
}

let sink: ((record: LogRecord) => void) | null = null;

/** Routes every log record to an exporter (the OTLP exporter installs itself here). */
export function setLogSink(next: ((record: LogRecord) => void) | null): void {
  sink = next;
}

const CONSOLE: Readonly<Record<LogSeverity, (...args: unknown[]) => void>> = {
  DEBUG: (...args) => console.debug(...args),
  INFO: (...args) => console.info(...args),
  WARN: (...args) => console.warn(...args),
  ERROR: (...args) => console.error(...args),
};

function write(severity: LogSeverity, message: string, attributes: Readonly<Record<string, string>> = {}): void {
  const context = getCurrentTraceContext();
  CONSOLE[severity](Object.keys(attributes).length > 0 ? `${message} ${JSON.stringify(attributes)}` : message);
  sink?.({
    timeUnixNano: BigInt(Date.now()) * 1_000_000n,
    severity,
    message,
    attributes,
    traceId: context?.traceId ?? null,
    spanId: context?.spanId ?? null,
  });
}

/** Writes to the console and, with an OTLP endpoint, to /v1/logs with the active trace and span ids. */
export const logger = {
  debug: (message: string, attributes?: Readonly<Record<string, string>>): void => write("DEBUG", message, attributes),
  info: (message: string, attributes?: Readonly<Record<string, string>>): void => write("INFO", message, attributes),
  warn: (message: string, attributes?: Readonly<Record<string, string>>): void => write("WARN", message, attributes),
  error: (message: string, attributes?: Readonly<Record<string, string>>): void => write("ERROR", message, attributes),
};
