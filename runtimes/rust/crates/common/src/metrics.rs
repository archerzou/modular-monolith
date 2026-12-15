//! Process-wide metrics registry exported as OTLP JSON sums and histograms (cumulative temporality).
//!
//! Every runtime emits the same instruments as the .NET reference.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{LazyLock, Mutex};

use crate::telemetry::unix_time_nanos;

pub const HTTP_SERVER_REQUEST_DURATION: &str = "http.server.request.duration";
pub const OUTBOX_DISPATCHED: &str = "outbox.dispatched";
pub const OUTBOX_FAILED: &str = "outbox.failed";
pub const EVENT_BUS_PUBLISHED: &str = "eventbus.published";
pub const EVENT_BUS_DELIVERED: &str = "eventbus.delivered";
pub const EVENT_BUS_RETRIED: &str = "eventbus.retried";
pub const EVENT_BUS_DEAD_LETTERED: &str = "eventbus.dead_lettered";

/// OpenTelemetry semantic-convention buckets for `http.server.request.duration` (seconds).
pub const HTTP_DURATION_BOUNDS: [f64; 14] = [
    0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0,
];

fn unit(name: &str) -> &'static str {
    match name {
        HTTP_SERVER_REQUEST_DURATION => "s",
        OUTBOX_DISPATCHED | OUTBOX_FAILED => "{message}",
        EVENT_BUS_PUBLISHED => "{event}",
        _ => "{delivery}",
    }
}

type Attributes = Vec<(String, String)>;
type SeriesKey = (String, Attributes);

#[derive(Clone)]
struct HistogramPoint {
    count: u64,
    sum: f64,
    buckets: [u64; HTTP_DURATION_BOUNDS.len() + 1],
}

pub struct Metrics {
    start_unix_nano: u64,
    recording: AtomicBool,
    counters: Mutex<BTreeMap<SeriesKey, i64>>,
    histograms: Mutex<BTreeMap<SeriesKey, HistogramPoint>>,
}

static METRICS: LazyLock<Metrics> = LazyLock::new(|| {
    let metrics = Metrics::new();
    metrics.set_recording(false);
    metrics
});

/// The process-wide registry. It records only once an OTLP exporter is running (see
/// [`Metrics::set_recording`]), so a process that exports nothing pays nothing per request, as in .NET, Go and Java.
pub fn metrics() -> &'static Metrics {
    &METRICS
}

fn series(name: &str, attributes: &[(&str, &str)]) -> SeriesKey {
    let mut attrs: Attributes = attributes
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect();
    attrs.sort();
    (name.to_string(), attrs)
}

fn otlp_attributes(attributes: &Attributes) -> Vec<serde_json::Value> {
    attributes
        .iter()
        .map(|(k, v)| serde_json::json!({ "key": k, "value": { "stringValue": v } }))
        .collect()
}

impl Default for Metrics {
    fn default() -> Self {
        Self::new()
    }
}

impl Metrics {
    pub fn new() -> Self {
        Self {
            start_unix_nano: unix_time_nanos(),
            recording: AtomicBool::new(true),
            counters: Mutex::new(BTreeMap::new()),
            histograms: Mutex::new(BTreeMap::new()),
        }
    }

    /// Turns recording on or off; while it is off, [`Metrics::add`] and [`Metrics::record`] return at once.
    pub fn set_recording(&self, recording: bool) {
        self.recording.store(recording, Ordering::Relaxed);
    }

    pub fn is_recording(&self) -> bool {
        self.recording.load(Ordering::Relaxed)
    }

    /// Increments a monotonic counter.
    pub fn add(&self, name: &str, delta: i64, attributes: &[(&str, &str)]) {
        if !self.is_recording() {
            return;
        }
        if let Ok(mut counters) = self.counters.lock() {
            *counters.entry(series(name, attributes)).or_insert(0) += delta;
        }
    }

    /// Adds one measurement to an explicit-bucket histogram ([`HTTP_DURATION_BOUNDS`]).
    pub fn record(&self, name: &str, value: f64, attributes: &[(&str, &str)]) {
        if !self.is_recording() {
            return;
        }
        if let Ok(mut histograms) = self.histograms.lock() {
            let point = histograms
                .entry(series(name, attributes))
                .or_insert(HistogramPoint {
                    count: 0,
                    sum: 0.0,
                    buckets: [0; HTTP_DURATION_BOUNDS.len() + 1],
                });
            point.count += 1;
            point.sum += value;
            let index = HTTP_DURATION_BOUNDS.partition_point(|bound| *bound < value);
            point.buckets[index] += 1;
        }
    }

    /// Renders every instrument as OTLP JSON metrics, sorted by name.
    pub fn collect(&self, now_unix_nano: u64) -> Vec<serde_json::Value> {
        let start = self.start_unix_nano.to_string();
        let time = now_unix_nano.to_string();
        let mut out: BTreeMap<String, serde_json::Value> = BTreeMap::new();

        let counters = self.counters.lock().map(|c| c.clone()).unwrap_or_default();
        for ((name, attrs), value) in counters {
            let entry = out.entry(name.clone()).or_insert_with(|| {
                serde_json::json!({
                    "name": name,
                    "unit": unit(&name),
                    "sum": { "aggregationTemporality": 2, "isMonotonic": true, "dataPoints": [] }
                })
            });
            if let Some(points) = entry["sum"]["dataPoints"].as_array_mut() {
                points.push(serde_json::json!({
                    "attributes": otlp_attributes(&attrs),
                    "startTimeUnixNano": start,
                    "timeUnixNano": time,
                    "asInt": value.to_string()
                }));
            }
        }

        let histograms = self
            .histograms
            .lock()
            .map(|h| h.clone())
            .unwrap_or_default();
        for ((name, attrs), point) in histograms {
            let entry = out.entry(name.clone()).or_insert_with(|| {
                serde_json::json!({
                    "name": name,
                    "unit": unit(&name),
                    "histogram": { "aggregationTemporality": 2, "dataPoints": [] }
                })
            });
            if let Some(points) = entry["histogram"]["dataPoints"].as_array_mut() {
                points.push(serde_json::json!({
                    "attributes": otlp_attributes(&attrs),
                    "startTimeUnixNano": start,
                    "timeUnixNano": time,
                    "count": point.count.to_string(),
                    "sum": point.sum,
                    "bucketCounts": point.buckets.iter().map(ToString::to_string).collect::<Vec<_>>(),
                    "explicitBounds": HTTP_DURATION_BOUNDS
                }));
            }
        }
        out.into_values().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn counters_and_histograms_render_as_cumulative_otlp() {
        let m = Metrics::default();
        m.set_recording(false);
        m.add(OUTBOX_DISPATCHED, 5, &[("context", "orders")]);
        m.record(HTTP_SERVER_REQUEST_DURATION, 1.0, &[("http.route", "/a")]);
        assert!(m.collect(1).is_empty());
        m.set_recording(true);
        assert!(m.collect(1).is_empty());
        m.add(OUTBOX_DISPATCHED, 2, &[("context", "orders")]);
        m.add(OUTBOX_DISPATCHED, 1, &[("context", "orders")]);
        m.add(EVENT_BUS_PUBLISHED, 1, &[("topic", "t")]);
        m.add(EVENT_BUS_DELIVERED, 1, &[]);
        m.record(HTTP_SERVER_REQUEST_DURATION, 0.005, &[("http.route", "/a")]);
        m.record(HTTP_SERVER_REQUEST_DURATION, 42.0, &[("http.route", "/a")]);

        let out = m.collect(2);
        let names: Vec<&str> = out.iter().filter_map(|v| v["name"].as_str()).collect();
        assert_eq!(
            names,
            [
                EVENT_BUS_DELIVERED,
                EVENT_BUS_PUBLISHED,
                HTTP_SERVER_REQUEST_DURATION,
                OUTBOX_DISPATCHED
            ]
        );
        let dispatched = &out[3];
        assert_eq!(dispatched["unit"], "{message}");
        assert_eq!(dispatched["sum"]["isMonotonic"], true);
        assert_eq!(dispatched["sum"]["dataPoints"][0]["asInt"], "3");
        assert_eq!(out[1]["unit"], "{event}");
        assert_eq!(out[0]["unit"], "{delivery}");
        let hist = &out[2];
        assert_eq!(hist["unit"], "s");
        let point = &hist["histogram"]["dataPoints"][0];
        assert_eq!(point["count"], "2");
        assert_eq!(
            point["bucketCounts"][0], "1",
            "0.005 is in the first bucket (le 0.005)"
        );
        assert_eq!(
            point["bucketCounts"][14], "1",
            "42 overflows into the last bucket"
        );
        assert!(std::ptr::eq(metrics(), metrics()));
    }
}
