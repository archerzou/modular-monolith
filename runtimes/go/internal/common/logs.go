package common

import (
	"context"
	"log/slog"
	"strconv"
	"time"
)

type otlpLogRecord struct {
	TimeUnixNano         string         `json:"timeUnixNano"`
	ObservedTimeUnixNano string         `json:"observedTimeUnixNano"`
	SeverityNumber       int            `json:"severityNumber"`
	SeverityText         string         `json:"severityText"`
	Body                 otlpAnyValue   `json:"body"`
	Attributes           []otlpKeyValue `json:"attributes,omitempty"`
	TraceID              string         `json:"traceId,omitempty"`
	SpanID               string         `json:"spanId,omitempty"`
}

// otlpSeverity maps slog levels to OTLP severity numbers (DEBUG 5, INFO 9, WARN 13, ERROR 17).
func otlpSeverity(level slog.Level) (int, string) {
	switch {
	case level >= slog.LevelError:
		return 17, "ERROR"
	case level >= slog.LevelWarn:
		return 13, "WARN"
	case level >= slog.LevelInfo:
		return 9, "INFO"
	default:
		return 5, "DEBUG"
	}
}

// LogHandler wraps inner so every record is also exported as an OTLP log record carrying the
// request's trace and span ids. Install it with slog.SetDefault(slog.New(t.LogHandler(inner))).
func (t *Telemetry) LogHandler(inner slog.Handler) slog.Handler {
	return &otlpLogHandler{inner: inner, telemetry: t}
}

type otlpLogHandler struct {
	inner     slog.Handler
	telemetry *Telemetry
	attrs     map[string]string // already qualified with the group they were added under
	group     string
}

func (h *otlpLogHandler) qualify(key string) string {
	if h.group == "" {
		return key
	}
	return h.group + "." + key
}

func (h *otlpLogHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.inner.Enabled(ctx, level)
}

func (h *otlpLogHandler) Handle(ctx context.Context, r slog.Record) error {
	if h.telemetry.Exporting() {
		attrs := make(map[string]string, len(h.attrs)+r.NumAttrs())
		for k, v := range h.attrs {
			attrs[k] = v
		}
		r.Attrs(func(a slog.Attr) bool {
			attrs[h.qualify(a.Key)] = a.Value.Resolve().String()
			return true
		})
		severity, text := otlpSeverity(r.Level)
		record := otlpLogRecord{
			TimeUnixNano:         strconv.FormatInt(r.Time.UnixNano(), 10),
			ObservedTimeUnixNano: strconv.FormatInt(time.Now().UnixNano(), 10),
			SeverityNumber:       severity,
			SeverityText:         text,
			Body:                 otlpAnyValue{StringValue: r.Message},
			Attributes:           keyValues(attrs),
		}
		if traceID, spanID, ok := ParseW3CTraceParent(TraceParentFromContext(ctx)); ok {
			record.TraceID, record.SpanID = traceID, spanID
		}
		select {
		case h.telemetry.logs <- record:
		default:
		}
	}
	return h.inner.Handle(ctx, r)
}

func (h *otlpLogHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	merged := make(map[string]string, len(h.attrs)+len(attrs))
	for k, v := range h.attrs {
		merged[k] = v
	}
	for _, a := range attrs {
		merged[h.qualify(a.Key)] = a.Value.Resolve().String()
	}
	return &otlpLogHandler{inner: h.inner.WithAttrs(attrs), telemetry: h.telemetry, attrs: merged, group: h.group}
}

func (h *otlpLogHandler) WithGroup(name string) slog.Handler {
	return &otlpLogHandler{inner: h.inner.WithGroup(name), telemetry: h.telemetry, attrs: h.attrs, group: h.qualify(name)}
}
