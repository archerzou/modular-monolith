package io.modularmonolith.common.telemetry;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.LoggerContext;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.classic.spi.IThrowableProxy;
import ch.qos.logback.core.AppenderBase;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.slf4j.LoggerFactory;
import tools.jackson.databind.ObjectMapper;

/**
 * Ships traces, logs and metrics to an OTLP/HTTP collector (/v1/traces, /v1/logs, /v1/metrics) as OTLP JSON.
 * Spans and logs are flushed every second (or per 64); metrics every OTEL_METRIC_EXPORT_INTERVAL.
 */
public final class OtlpHttpExporter implements TraceContext.Exporter, AutoCloseable {
    private static final String SCOPE = "ModularMonolith.Java.Telemetry";
    private static final String APPENDER_NAME = "otlp";

    private final String baseUrl;
    private final ObjectMapper objectMapper;
    private final Metrics metrics;
    private final long metricIntervalMillis;
    private final HttpClient httpClient;
    private final Map<String, Object> resource;
    private final LinkedBlockingQueue<TraceContext.RecordedSpan> spans = new LinkedBlockingQueue<>(4096);
    private final LinkedBlockingQueue<Map<String, Object>> logs = new LinkedBlockingQueue<>(4096);
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final OtlpLogAppender appender = new OtlpLogAppender();
    private Thread exporterThread;

    public OtlpHttpExporter(String serviceName, String endpoint, ObjectMapper objectMapper) {
        this(serviceName, endpoint, objectMapper, Metrics.global(), 60_000);
    }

    public OtlpHttpExporter(
            String serviceName, String endpoint, ObjectMapper objectMapper, Metrics metrics, long metricIntervalMillis) {
        String trimmed = endpoint != null ? endpoint.strip().replaceAll("/+$", "") : "";
        this.baseUrl = trimmed.isEmpty() ? null : trimmed.replaceAll("/v1/traces$", "");
        this.objectMapper = objectMapper;
        this.metrics = metrics;
        this.metricIntervalMillis = Math.max(100, metricIntervalMillis);
        this.httpClient = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(2)).build();
        this.resource = Map.of("attributes", List.of(
                stringAttribute("service.name", serviceName),
                stringAttribute("telemetry.sdk.language", "java"),
                stringAttribute("process.runtime.name", "Java " + Runtime.version().feature())));
    }

    public synchronized void start() {
        // Without a collector nothing reads the registry, so it stops recording too.
        metrics.setRecording(baseUrl != null);
        if (baseUrl == null || !running.compareAndSet(false, true)) {
            return;
        }
        if (LoggerFactory.getILoggerFactory() instanceof LoggerContext context) {
            appender.setContext(context);
            appender.setName(APPENDER_NAME);
            appender.start();
            context.getLogger(Logger.ROOT_LOGGER_NAME).addAppender(appender);
        }
        exporterThread = Thread.ofVirtual().name("modular-monolith-otlp-exporter").start(this::exportLoop);
    }

    @Override
    public void export(TraceContext.RecordedSpan span) {
        if (running.get()) {
            spans.offer(span);
        }
    }

    @Override
    public boolean isRecording() {
        return running.get();
    }

    private void exportLoop() {
        long nextMetrics = System.currentTimeMillis() + metricIntervalMillis;
        while (running.get()) {
            try {
                TimeUnit.MILLISECONDS.sleep(Math.min(1000, metricIntervalMillis));
                flush();
                if (System.currentTimeMillis() >= nextMetrics) {
                    nextMetrics = System.currentTimeMillis() + metricIntervalMillis;
                    exportMetrics();
                }
            } catch (InterruptedException ex) {
                Thread.currentThread().interrupt();
                return;
            }
        }
    }

    /** Sends every queued span and log record. */
    public void flush() {
        List<TraceContext.RecordedSpan> spanBatch = new ArrayList<>();
        while (spans.drainTo(spanBatch, 256) > 0) {
            List<Map<String, Object>> otlpSpans = spanBatch.stream().map(OtlpHttpExporter::toOtlpSpan).toList();
            post("/v1/traces", Map.of("resourceSpans", List.of(Map.of(
                    "resource", resource,
                    "scopeSpans", List.of(Map.of("scope", Map.of("name", SCOPE), "spans", otlpSpans))))));
            spanBatch.clear();
        }
        List<Map<String, Object>> logBatch = new ArrayList<>();
        while (logs.drainTo(logBatch, 256) > 0) {
            post("/v1/logs", Map.of("resourceLogs", List.of(Map.of(
                    "resource", resource,
                    "scopeLogs", List.of(Map.of("scope", Map.of("name", SCOPE), "logRecords", List.copyOf(logBatch)))))));
            logBatch.clear();
        }
    }

    public void exportMetrics() {
        List<Map<String, Object>> collected = metrics.collect(TraceContext.nowUnixNano());
        if (collected.isEmpty()) {
            return;
        }
        post("/v1/metrics", Map.of("resourceMetrics", List.of(Map.of(
                "resource", resource,
                "scopeMetrics", List.of(Map.of("scope", Map.of("name", SCOPE), "metrics", collected))))));
    }

    private void post(String path, Map<String, Object> payload) {
        try {
            HttpRequest request = HttpRequest.newBuilder(URI.create(baseUrl + path))
                    .timeout(Duration.ofSeconds(3))
                    .header("Content-Type", "application/json")
                    .POST(HttpRequest.BodyPublishers.ofString(objectMapper.writeValueAsString(payload)))
                    .build();
            httpClient.send(request, HttpResponse.BodyHandlers.discarding());
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        } catch (Exception ex) {
            // Non-fatal: the collector may be offline in local development. Not logged, or it would loop.
        }
    }

    private static Map<String, Object> toOtlpSpan(TraceContext.RecordedSpan s) {
        Map<String, Object> spanObj = new LinkedHashMap<>();
        spanObj.put("traceId", s.traceId());
        spanObj.put("spanId", s.spanId());
        if (s.parentSpanId() != null && !s.parentSpanId().isBlank()) {
            spanObj.put("parentSpanId", s.parentSpanId());
        }
        spanObj.put("name", s.name());
        spanObj.put("kind", s.kind().otlpValue());
        spanObj.put("startTimeUnixNano", Long.toString(s.startTimeUnixNano()));
        spanObj.put("endTimeUnixNano", Long.toString(s.endTimeUnixNano()));
        List<Map<String, Object>> attrs = new ArrayList<>();
        s.attributes().forEach((k, v) -> attrs.add(stringAttribute(k, v)));
        spanObj.put("attributes", attrs);
        Map<String, Object> status = new LinkedHashMap<>();
        status.put("code", s.isError() ? 2 : 1);
        if (s.isError() && s.errorMessage() != null) {
            status.put("message", s.errorMessage());
        }
        spanObj.put("status", status);
        return spanObj;
    }

    /** One OTLP JSON log record, carrying the trace and span ids active on the logging thread. */
    static Map<String, Object> toOtlpLog(ILoggingEvent event, TraceContext context) {
        Level level = event.getLevel();
        int severityNumber;
        String severityText;
        if (level.isGreaterOrEqual(Level.ERROR)) {
            severityNumber = 17;
            severityText = "ERROR";
        } else if (level.isGreaterOrEqual(Level.WARN)) {
            severityNumber = 13;
            severityText = "WARN";
        } else if (level.isGreaterOrEqual(Level.INFO)) {
            severityNumber = 9;
            severityText = "INFO";
        } else {
            severityNumber = 5;
            severityText = "DEBUG";
        }
        String time = Long.toString(event.getTimeStamp() * 1_000_000L);
        List<Map<String, Object>> attributes = new ArrayList<>();
        attributes.add(stringAttribute("log.logger", event.getLoggerName()));
        IThrowableProxy thrown = event.getThrowableProxy();
        if (thrown != null) {
            attributes.add(stringAttribute("exception.type", thrown.getClassName()));
            attributes.add(stringAttribute("exception.message", thrown.getMessage()));
        }
        Map<String, Object> record = new LinkedHashMap<>();
        record.put("timeUnixNano", time);
        record.put("observedTimeUnixNano", time);
        record.put("severityNumber", severityNumber);
        record.put("severityText", severityText);
        record.put("body", Map.of("stringValue", event.getFormattedMessage()));
        record.put("attributes", attributes);
        if (context != null) {
            record.put("traceId", context.traceId());
            record.put("spanId", context.spanId());
        }
        return record;
    }

    private static Map<String, Object> stringAttribute(String key, String value) {
        return Map.of("key", key, "value", Map.of("stringValue", value != null ? value : ""));
    }

    @Override
    public synchronized void close() {
        if (!running.compareAndSet(true, false)) {
            return;
        }
        if (LoggerFactory.getILoggerFactory() instanceof LoggerContext context) {
            context.getLogger(Logger.ROOT_LOGGER_NAME).detachAppender(appender);
        }
        appender.stop();
        if (exporterThread != null) {
            exporterThread.interrupt();
            exporterThread = null;
        }
        flush();
        exportMetrics();
    }

    /** Queues every Logback event for /v1/logs. */
    private final class OtlpLogAppender extends AppenderBase<ILoggingEvent> {
        @Override
        protected void append(ILoggingEvent event) {
            logs.offer(toOtlpLog(event, TraceContext.current()));
        }
    }
}
