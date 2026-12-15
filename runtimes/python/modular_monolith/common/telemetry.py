from __future__ import annotations

import asyncio
import json
import logging
import re
import secrets
import time
import urllib.request
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, TypeVar

from modular_monolith.common.metrics import Metrics
from modular_monolith.common.metrics import metrics as process_metrics

_TRACEPARENT_RE = re.compile(r"^[0-9a-f]{2}-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$")


@dataclass(frozen=True)
class TraceContext:
    trace_id: str
    span_id: str
    trace_flags: str = "01"

    def to_traceparent(self) -> str:
        return f"00-{self.trace_id}-{self.span_id}-{self.trace_flags}"


@dataclass
class SpanRecord:
    trace_id: str
    span_id: str
    parent_span_id: str | None
    name: str
    kind: int  # OTLP SpanKind: 1=INTERNAL, 2=SERVER, 3=CLIENT, 4=PRODUCER, 5=CONSUMER
    start_time_unix_nano: int
    end_time_unix_nano: int
    attributes: dict[str, Any] = field(default_factory=dict)
    status_error: str | None = None


_CURRENT_TRACE: ContextVar[TraceContext | None] = ContextVar("modular_monolith_trace_context", default=None)


_SPAN_SINK: Callable[[SpanRecord], None] | None = None


def set_span_sink(sink: Callable[[SpanRecord], None] | None) -> None:
    global _SPAN_SINK
    _SPAN_SINK = sink


def parse_traceparent(raw: str | None) -> TraceContext | None:
    if not raw:
        return None
    match = _TRACEPARENT_RE.match(raw.strip().lower())
    if not match:
        return None
    trace_id, span_id, flags = match.groups()
    if trace_id == "0" * 32 or span_id == "0" * 16:
        return None
    return TraceContext(trace_id=trace_id, span_id=span_id, trace_flags=flags)


def current_trace_context() -> TraceContext | None:
    return _CURRENT_TRACE.get()


def current_traceparent() -> str | None:
    ctx = _CURRENT_TRACE.get()
    return ctx.to_traceparent() if ctx is not None else None


@contextmanager
def trace_span(
    name: str,
    kind: int = 1,
    parent_traceparent: str | None = None,
    attributes: dict[str, Any] | None = None,
) -> Iterator[TraceContext]:
    parent = parse_traceparent(parent_traceparent) if parent_traceparent else _CURRENT_TRACE.get()
    trace_id = parent.trace_id if parent else secrets.token_hex(16)
    parent_span_id = parent.span_id if parent else None
    flags = parent.trace_flags if parent else "01"
    span_id = secrets.token_hex(8)
    ctx = TraceContext(trace_id=trace_id, span_id=span_id, trace_flags=flags)

    token = _CURRENT_TRACE.set(ctx)
    start_ns = time.time_ns()
    err_msg: str | None = None
    try:
        yield ctx
    except Exception as exc:
        err_msg = str(exc)
        raise
    finally:
        end_ns = time.time_ns()
        _CURRENT_TRACE.reset(token)
        if _SPAN_SINK is not None:
            _SPAN_SINK(
                SpanRecord(
                    trace_id=trace_id,
                    span_id=span_id,
                    parent_span_id=parent_span_id,
                    name=name,
                    kind=kind,
                    start_time_unix_nano=start_ns,
                    end_time_unix_nano=max(start_ns + 1, end_ns),
                    attributes=dict(attributes) if attributes else {},
                    status_error=err_msg,
                )
            )


_SEVERITY = ((logging.ERROR, 17, "ERROR"), (logging.WARNING, 13, "WARN"), (logging.INFO, 9, "INFO"))


def _otlp_attribute(key: str, value: Any) -> dict[str, Any]:
    if isinstance(value, bool):
        return {"key": key, "value": {"boolValue": value}}
    if isinstance(value, int):
        return {"key": key, "value": {"intValue": str(value)}}
    return {"key": key, "value": {"stringValue": str(value)}}


def otlp_log_record(record: logging.LogRecord) -> dict[str, Any]:
    """One OTLP JSON log record, carrying the trace and span ids active when it was logged."""
    severity_number, severity_text = 5, "DEBUG"
    for level, number, text in _SEVERITY:
        if record.levelno >= level:
            severity_number, severity_text = number, text
            break
    timestamp = str(int(record.created * 1_000_000_000))
    item: dict[str, Any] = {
        "timeUnixNano": timestamp,
        "observedTimeUnixNano": timestamp,
        "severityNumber": severity_number,
        "severityText": severity_text,
        "body": {"stringValue": record.getMessage()},
        "attributes": [_otlp_attribute("log.logger", record.name)],
    }
    if record.exc_info and record.exc_info[1] is not None:
        item["attributes"].append(_otlp_attribute("exception.message", str(record.exc_info[1])))
    ctx = _CURRENT_TRACE.get()
    if ctx is not None:
        item["traceId"] = ctx.trace_id
        item["spanId"] = ctx.span_id
    return item


class OtlpLogHandler(logging.Handler):
    """A logging handler that queues every record for OTLP /v1/logs."""

    def __init__(self, exporter: OtlpHttpExporter) -> None:
        super().__init__()
        self._exporter = exporter

    def emit(self, record: logging.LogRecord) -> None:
        self._exporter.enqueue_log(otlp_log_record(record))


class OtlpHttpExporter:
    """Ships traces, logs and metrics to an OTLP/HTTP collector as OTLP JSON.

    Spans and logs are flushed every second; metrics every OTEL_METRIC_EXPORT_INTERVAL.
    """

    def __init__(
        self,
        service_name: str,
        endpoint: str | None,
        registry: Metrics | None = None,
        metric_interval_seconds: float = 60.0,
    ) -> None:
        self._base_url: str | None = None
        if endpoint and endpoint.strip():
            base = endpoint.strip().rstrip("/")
            self._base_url = base.removesuffix("/v1/traces")
        self._resource = {
            "attributes": [
                _otlp_attribute("service.name", service_name),
                _otlp_attribute("telemetry.sdk.language", "python"),
            ]
        }
        self._metrics = registry if registry is not None else process_metrics
        if self._base_url is not None:
            self._metrics.recording = True
        self._metric_interval = max(0.1, metric_interval_seconds)
        # deques are thread-safe for append/popleft, so logging from worker threads is fine.
        self._spans: deque[SpanRecord] = deque(maxlen=2048)
        self._logs: deque[dict[str, Any]] = deque(maxlen=2048)
        self._log_handler = OtlpLogHandler(self)
        self._task: asyncio.Task[None] | None = None

    def enqueue(self, span: SpanRecord) -> None:
        if self._base_url is not None:
            self._spans.append(span)

    def enqueue_log(self, record: dict[str, Any]) -> None:
        if self._base_url is not None:
            self._logs.append(record)

    async def start(self) -> None:
        if self._base_url is None or self._task is not None:
            return
        set_span_sink(self.enqueue)
        logging.getLogger().addHandler(self._log_handler)
        self._task = asyncio.create_task(self._export_loop(), name="modular-monolith-otlp-exporter")

    async def stop(self) -> None:
        set_span_sink(None)
        logging.getLogger().removeHandler(self._log_handler)
        if self._task is not None:
            self._task.cancel()
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
            await self.flush()
            await self.export_metrics()

    async def _export_loop(self) -> None:
        next_metrics = time.monotonic() + self._metric_interval
        while True:
            await asyncio.sleep(min(1.0, self._metric_interval))
            await self.flush()
            if time.monotonic() >= next_metrics:
                next_metrics = time.monotonic() + self._metric_interval
                await self.export_metrics()

    async def flush(self) -> None:
        spans = _drain(self._spans)
        if spans:
            await self._post(
                "/v1/traces",
                {
                    "resourceSpans": [
                        {
                            "resource": self._resource,
                            "scopeSpans": [{"scope": _SCOPE, "spans": [_otlp_span(s) for s in spans]}],
                        }
                    ]
                },
            )
        logs = _drain(self._logs)
        if logs:
            await self._post(
                "/v1/logs",
                {"resourceLogs": [{"resource": self._resource, "scopeLogs": [{"scope": _SCOPE, "logRecords": logs}]}]},
            )

    async def export_metrics(self) -> None:
        collected = self._metrics.collect()
        if collected:
            await self._post(
                "/v1/metrics",
                {
                    "resourceMetrics": [
                        {"resource": self._resource, "scopeMetrics": [{"scope": _SCOPE, "metrics": collected}]}
                    ]
                },
            )

    async def _post(self, path: str, payload: dict[str, Any]) -> None:
        if self._base_url is None:
            return
        body = json.dumps(payload).encode("utf-8")
        url = f"{self._base_url}{path}"

        def _send() -> None:
            req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"}, method="POST")
            with urllib.request.urlopen(req, timeout=2.0):
                pass

        with suppress(Exception):
            await asyncio.to_thread(_send)


_SCOPE = {"name": "modular_monolith.python"}
_T = TypeVar("_T")


def _drain(queue: deque[_T]) -> list[_T]:
    items: list[_T] = []
    while queue:
        try:
            items.append(queue.popleft())
        except IndexError:
            break
    return items


def _otlp_span(s: SpanRecord) -> dict[str, Any]:
    item: dict[str, Any] = {
        "traceId": s.trace_id,
        "spanId": s.span_id,
        "name": s.name,
        "kind": s.kind,
        "startTimeUnixNano": str(s.start_time_unix_nano),
        "endTimeUnixNano": str(s.end_time_unix_nano),
        "attributes": [_otlp_attribute(k, v) for k, v in s.attributes.items()],
        "status": {"code": 2, "message": s.status_error} if s.status_error else {"code": 1},
    }
    if s.parent_span_id:
        item["parentSpanId"] = s.parent_span_id
    return item
