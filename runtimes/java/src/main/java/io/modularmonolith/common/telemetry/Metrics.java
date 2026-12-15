package io.modularmonolith.common.telemetry;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Process-wide metrics registry exported as OTLP JSON sums and histograms (cumulative temporality).
 * Every runtime emits the same instruments as the .NET reference.
 */
public final class Metrics {
    public static final String HTTP_SERVER_REQUEST_DURATION = "http.server.request.duration";
    public static final String OUTBOX_DISPATCHED = "outbox.dispatched";
    public static final String OUTBOX_FAILED = "outbox.failed";
    public static final String EVENT_BUS_PUBLISHED = "eventbus.published";
    public static final String EVENT_BUS_DELIVERED = "eventbus.delivered";
    public static final String EVENT_BUS_RETRIED = "eventbus.retried";
    public static final String EVENT_BUS_DEAD_LETTERED = "eventbus.dead_lettered";

    /** OpenTelemetry semantic-convention buckets for http.server.request.duration (seconds). */
    public static final List<Double> HTTP_DURATION_BOUNDS =
            List.of(0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1.0, 2.5, 5.0, 7.5, 10.0);

    private static final Metrics GLOBAL = new Metrics();

    private record Series(String name, Map<String, String> attributes) {
    }

    private static final class Histogram {
        long count;
        double sum;
        final long[] buckets = new long[HTTP_DURATION_BOUNDS.size() + 1];
    }

    private final long startUnixNano = TraceContext.nowUnixNano();
    private final Map<Series, Long> counters = new LinkedHashMap<>();
    private final Map<Series, Histogram> histograms = new LinkedHashMap<>();
    private volatile boolean recording = true;

    /** The process-wide registry. The OTLP exporter turns recording off when no endpoint is configured. */
    public static Metrics global() {
        return GLOBAL;
    }

    public boolean isRecording() {
        return recording;
    }

    public void setRecording(boolean recording) {
        this.recording = recording;
    }

    private static Series series(String name, Map<String, String> attributes) {
        return new Series(name, new TreeMap<>(attributes));
    }

    public void add(String name, long delta, Map<String, String> attributes) {
        if (!recording) {
            return;
        }
        synchronized (this) {
            counters.merge(series(name, attributes), delta, Long::sum);
        }
    }

    public void record(String name, double value, Map<String, String> attributes) {
        if (!recording) {
            return;
        }
        recordPoint(name, value, attributes);
    }

    private synchronized void recordPoint(String name, double value, Map<String, String> attributes) {
        Histogram point = histograms.computeIfAbsent(series(name, attributes), k -> new Histogram());
        point.count++;
        point.sum += value;
        int index = 0;
        while (index < HTTP_DURATION_BOUNDS.size() && HTTP_DURATION_BOUNDS.get(index) < value) {
            index++;
        }
        point.buckets[index]++;
    }

    private static String unit(String name) {
        return switch (name) {
            case HTTP_SERVER_REQUEST_DURATION -> "s";
            case OUTBOX_DISPATCHED, OUTBOX_FAILED -> "{message}";
            case EVENT_BUS_PUBLISHED -> "{event}";
            default -> "{delivery}";
        };
    }

    private static List<Map<String, Object>> attributes(Map<String, String> attributes) {
        List<Map<String, Object>> out = new ArrayList<>();
        attributes.forEach((k, v) -> out.add(Map.of("key", k, "value", Map.of("stringValue", v))));
        return out;
    }

    /** Renders every instrument as OTLP JSON metrics, sorted by name. */
    @SuppressWarnings("unchecked")
    public synchronized List<Map<String, Object>> collect(long nowUnixNano) {
        String start = Long.toString(startUnixNano);
        String now = Long.toString(nowUnixNano);
        Map<String, Map<String, Object>> out = new TreeMap<>();
        counters.forEach((series, value) -> {
            Map<String, Object> metric = out.computeIfAbsent(series.name(), name -> {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("name", name);
                m.put("unit", unit(name));
                m.put("sum", new LinkedHashMap<>(Map.of(
                        "aggregationTemporality", 2, "isMonotonic", true, "dataPoints", new ArrayList<>())));
                return m;
            });
            ((List<Object>) ((Map<String, Object>) metric.get("sum")).get("dataPoints")).add(Map.of(
                    "attributes", attributes(series.attributes()),
                    "startTimeUnixNano", start,
                    "timeUnixNano", now,
                    "asInt", Long.toString(value)));
        });
        histograms.forEach((series, point) -> {
            Map<String, Object> metric = out.computeIfAbsent(series.name(), name -> {
                Map<String, Object> m = new LinkedHashMap<>();
                m.put("name", name);
                m.put("unit", unit(name));
                m.put("histogram", new LinkedHashMap<>(Map.of(
                        "aggregationTemporality", 2, "dataPoints", new ArrayList<>())));
                return m;
            });
            ((List<Object>) ((Map<String, Object>) metric.get("histogram")).get("dataPoints")).add(Map.of(
                    "attributes", attributes(series.attributes()),
                    "startTimeUnixNano", start,
                    "timeUnixNano", now,
                    "count", Long.toString(point.count),
                    "sum", point.sum,
                    "bucketCounts", Arrays.stream(point.buckets).mapToObj(Long::toString).toList(),
                    "explicitBounds", HTTP_DURATION_BOUNDS));
        });
        return new ArrayList<>(out.values());
    }
}
