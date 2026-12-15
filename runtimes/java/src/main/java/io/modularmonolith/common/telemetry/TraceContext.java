package io.modularmonolith.common.telemetry;

import java.time.Instant;
import java.util.HexFormat;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;

public final class TraceContext {
    public enum SpanKind {
        INTERNAL(1),
        SERVER(2),
        CLIENT(3),
        PRODUCER(4),
        CONSUMER(5);

        private final int otlpValue;

        SpanKind(int otlpValue) {
            this.otlpValue = otlpValue;
        }

        public int otlpValue() {
            return otlpValue;
        }
    }

    public record RecordedSpan(
            String traceId,
            String spanId,
            String parentSpanId,
            String name,
            SpanKind kind,
            long startTimeUnixNano,
            long endTimeUnixNano,
            boolean isError,
            String errorMessage,
            Map<String, String> attributes) {
    }

    public interface Exporter {
        void export(RecordedSpan span);

        /** False when finished spans would be dropped, so they are not timed or built at all. */
        default boolean isRecording() {
            return true;
        }
    }

    private static final Exporter NOT_RECORDING = new Exporter() {
        @Override
        public void export(RecordedSpan span) {
            // No collector is configured.
        }

        @Override
        public boolean isRecording() {
            return false;
        }
    };

    private static final ThreadLocal<TraceContext> CURRENT = new ThreadLocal<>();
    private static volatile Exporter globalExporter = NOT_RECORDING;

    private final String traceId;
    private final String spanId;

    public TraceContext(String traceId, String spanId) {
        this.traceId = traceId;
        this.spanId = spanId;
    }

    public static void setGlobalExporter(Exporter exporter) {
        globalExporter = exporter != null ? exporter : NOT_RECORDING;
    }

    /** True when spans are exported. Without a collector a span only carries the trace context. */
    public static boolean isRecording() {
        return globalExporter.isRecording();
    }

    /** Wall-clock time in Unix nanoseconds, as OTLP timestamps expect. */
    public static long nowUnixNano() {
        Instant now = Instant.now();
        return now.getEpochSecond() * 1_000_000_000L + now.getNano();
    }

    public static TraceContext current() {
        return CURRENT.get();
    }

    public static String currentTraceParent() {
        TraceContext ctx = CURRENT.get();
        return ctx != null ? ctx.toTraceParent() : null;
    }

    public static TraceContext parseOrNew(String traceParentHeader) {
        TraceContext parsed = tryParse(traceParentHeader);
        return parsed != null ? parsed : newRoot();
    }

    public static TraceContext tryParse(String traceParentHeader) {
        if (traceParentHeader == null || traceParentHeader.isBlank()) {
            return null;
        }
        String[] parts = traceParentHeader.trim().split("-");
        if (parts.length != 4) {
            return null;
        }
        String tid = parts[1].toLowerCase();
        String sid = parts[2].toLowerCase();
        if (tid.length() != 32 || sid.length() != 16 || isAllZeros(tid) || isAllZeros(sid)) {
            return null;
        }
        for (int i = 0; i < tid.length(); i++) {
            if (Character.digit(tid.charAt(i), 16) < 0) {
                return null;
            }
        }
        for (int i = 0; i < sid.length(); i++) {
            if (Character.digit(sid.charAt(i), 16) < 0) {
                return null;
            }
        }
        return new TraceContext(tid, sid);
    }

    public static TraceContext newRoot() {
        return new TraceContext(randomHex(16), randomHex(8));
    }

    public static SpanScope startSpan(
            String name,
            SpanKind kind,
            String explicitParentTraceParent,
            Map<String, String> attributes) {
        TraceContext previous = CURRENT.get();
        TraceContext parent = explicitParentTraceParent != null
                ? tryParse(explicitParentTraceParent)
                : previous;

        String traceId = parent != null ? parent.traceId() : randomHex(16);
        String parentSpanId = parent != null ? parent.spanId() : "";
        String spanId = randomHex(8);

        TraceContext active = new TraceContext(traceId, spanId);
        CURRENT.set(active);
        return new SpanScope(active, previous, parentSpanId, name, kind, attributes);
    }

    public String traceId() {
        return traceId;
    }

    public String spanId() {
        return spanId;
    }

    public String toTraceParent() {
        return "00-" + traceId + "-" + spanId + "-01";
    }

    private static boolean isAllZeros(String s) {
        for (int i = 0; i < s.length(); i++) {
            if (s.charAt(i) != '0') {
                return false;
            }
        }
        return true;
    }

    private static String randomHex(int byteCount) {
        byte[] bytes = new byte[byteCount];
        ThreadLocalRandom.current().nextBytes(bytes);
        if (isAllZeroBytes(bytes)) {
            bytes[byteCount - 1] = 1;
        }
        return HexFormat.of().formatHex(bytes);
    }

    private static boolean isAllZeroBytes(byte[] bytes) {
        for (byte b : bytes) {
            if (b != 0) {
                return false;
            }
        }
        return true;
    }

    public static final class SpanScope implements AutoCloseable {
        private final TraceContext context;
        private final TraceContext previous;
        private final String parentSpanId;
        private final String name;
        private final SpanKind kind;
        private final Map<String, String> attributes;
        private final boolean recording;
        private final long startTimeUnixNano;
        private boolean error;
        private String errorMessage;

        private SpanScope(
                TraceContext context,
                TraceContext previous,
                String parentSpanId,
                String name,
                SpanKind kind,
                Map<String, String> attributes) {
            this.context = context;
            this.previous = previous;
            this.parentSpanId = parentSpanId;
            this.name = name;
            this.kind = kind;
            this.recording = isRecording();
            this.attributes = recording && attributes != null ? Map.copyOf(attributes) : Map.of();
            this.startTimeUnixNano = recording ? nowUnixNano() : 0L;
        }

        public TraceContext context() {
            return context;
        }

        public void recordError(Throwable ex) {
            this.error = true;
            this.errorMessage = ex != null && ex.getMessage() != null ? ex.getMessage() : "Error";
        }

        @Override
        public void close() {
            if (previous != null) {
                CURRENT.set(previous);
            } else {
                CURRENT.remove();
            }
            if (!recording) {
                return;
            }
            long endNano = Math.max(startTimeUnixNano + 1_000L, nowUnixNano());
            globalExporter.export(new RecordedSpan(
                    context.traceId(),
                    context.spanId(),
                    parentSpanId,
                    name,
                    kind,
                    startTimeUnixNano,
                    endNano,
                    error,
                    errorMessage,
                    attributes));
        }
    }
}
