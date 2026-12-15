"""Process-wide metrics registry exported as OTLP JSON sums and histograms (cumulative temporality).

Every runtime emits the same instruments as the .NET reference.
"""

from __future__ import annotations

import bisect
import threading
import time
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

HTTP_SERVER_REQUEST_DURATION = "http.server.request.duration"
OUTBOX_DISPATCHED = "outbox.dispatched"
OUTBOX_FAILED = "outbox.failed"
EVENT_BUS_PUBLISHED = "eventbus.published"
EVENT_BUS_DELIVERED = "eventbus.delivered"
EVENT_BUS_RETRIED = "eventbus.retried"
EVENT_BUS_DEAD_LETTERED = "eventbus.dead_lettered"

# OpenTelemetry semantic-convention buckets for http.server.request.duration (seconds).
HTTP_DURATION_BOUNDS: tuple[float, ...] = (0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10)

_UNITS = {
    HTTP_SERVER_REQUEST_DURATION: "s",
    OUTBOX_DISPATCHED: "{message}",
    OUTBOX_FAILED: "{message}",
    EVENT_BUS_PUBLISHED: "{event}",
}

_Series = tuple[str, tuple[tuple[str, str], ...]]


@dataclass
class _Histogram:
    count: int = 0
    total: float = 0.0
    buckets: list[int] = field(default_factory=lambda: [0] * (len(HTTP_DURATION_BOUNDS) + 1))


def _otlp_attributes(attrs: tuple[tuple[str, str], ...]) -> list[dict[str, Any]]:
    return [{"key": k, "value": {"stringValue": v}} for k, v in attrs]


class Metrics:
    def __init__(self) -> None:
        self._start = time.time_ns()
        self._lock = threading.Lock()
        self._counters: dict[_Series, int] = {}
        self._histograms: dict[_Series, _Histogram] = {}
        self.recording = True

    def add(self, name: str, delta: int = 1, attributes: Mapping[str, str] | None = None) -> None:
        if not self.recording:
            return
        key = (name, tuple(sorted((attributes or {}).items())))
        with self._lock:
            self._counters[key] = self._counters.get(key, 0) + delta

    def record(self, name: str, value: float, attributes: Mapping[str, str] | None = None) -> None:
        if not self.recording:
            return
        key = (name, tuple(sorted((attributes or {}).items())))
        with self._lock:
            point = self._histograms.setdefault(key, _Histogram())
            point.count += 1
            point.total += value
            point.buckets[bisect.bisect_left(HTTP_DURATION_BOUNDS, value)] += 1

    def collect(self, now_unix_nano: int | None = None) -> list[dict[str, Any]]:
        start = str(self._start)
        now = str(now_unix_nano if now_unix_nano is not None else time.time_ns())
        with self._lock:
            counters = dict(self._counters)
            histograms = {k: _Histogram(v.count, v.total, list(v.buckets)) for k, v in self._histograms.items()}
        out: dict[str, dict[str, Any]] = {}
        for (name, attrs), value in counters.items():
            metric = out.setdefault(
                name,
                {
                    "name": name,
                    "unit": _UNITS.get(name, "{delivery}"),
                    "sum": {"aggregationTemporality": 2, "isMonotonic": True, "dataPoints": []},
                },
            )
            metric["sum"]["dataPoints"].append(
                {
                    "attributes": _otlp_attributes(attrs),
                    "startTimeUnixNano": start,
                    "timeUnixNano": now,
                    "asInt": str(value),
                }
            )
        for (name, attrs), point in histograms.items():
            metric = out.setdefault(
                name,
                {
                    "name": name,
                    "unit": _UNITS.get(name, ""),
                    "histogram": {"aggregationTemporality": 2, "dataPoints": []},
                },
            )
            metric["histogram"]["dataPoints"].append(
                {
                    "attributes": _otlp_attributes(attrs),
                    "startTimeUnixNano": start,
                    "timeUnixNano": now,
                    "count": str(point.count),
                    "sum": point.total,
                    "bucketCounts": [str(c) for c in point.buckets],
                    "explicitBounds": list(HTTP_DURATION_BOUNDS),
                }
            )
        return [out[name] for name in sorted(out)]


# The process-wide registry. It records only once an OTLP exporter with an endpoint is created, so a process that
# exports nothing pays nothing per request, as in .NET, Go and Java.
metrics = Metrics()
metrics.recording = False
