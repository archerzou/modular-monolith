package common_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

// otlpSink records every OTLP JSON body by path.
type otlpSink struct {
	mu     sync.Mutex
	bodies map[string][]map[string]any
}

func (s *otlpSink) handler(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	var body map[string]any
	_ = json.Unmarshal(raw, &body)
	s.mu.Lock()
	s.bodies[r.URL.Path] = append(s.bodies[r.URL.Path], body)
	s.mu.Unlock()
	w.WriteHeader(http.StatusOK)
}

func (s *otlpSink) get(path string) []map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]map[string]any(nil), s.bodies[path]...)
}

func dig(v any, path ...any) any {
	for _, p := range path {
		switch k := p.(type) {
		case string:
			m, _ := v.(map[string]any)
			v = m[k]
		case int:
			a, _ := v.([]any)
			if k >= len(a) {
				return nil
			}
			v = a[k]
		}
	}
	return v
}

func TestTelemetryExportsMetricsAndLogsAsOTLPJSON(t *testing.T) {
	sink := &otlpSink{bodies: map[string][]map[string]any{}}
	srv := httptest.NewServer(http.HandlerFunc(sink.handler))
	defer srv.Close()

	telemetry := common.NewTelemetry(common.Config{
		OtelServiceName:          "ModularMonolith.Test",
		OtelHttpEndpoint:         srv.URL + "/v1/traces",
		OtelMetricExportInterval: 20 * time.Millisecond,
	})
	ctx, cancel := context.WithCancel(context.Background())
	telemetry.Start(ctx)

	metrics := telemetry.Metrics()
	metrics.Add(common.MetricOutboxDispatched, 2, map[string]string{"context": "orders"})
	metrics.Add(common.MetricOutboxDispatched, 1, map[string]string{"context": "orders"})
	metrics.Record(common.MetricHTTPServerRequestDuration, 0.003, map[string]string{"http.route": "/api/users/me"})
	metrics.Record(common.MetricHTTPServerRequestDuration, 42, map[string]string{"http.route": "/api/users/me"})
	metrics.Observe(func(report func(string, int64, map[string]string)) {
		report(common.MetricEventBusDelivered, 7, map[string]string{"topic": "orders.order-placed"})
	})

	logger := slog.New(telemetry.LogHandler(slog.NewTextHandler(io.Discard, nil))).With("module", "orders").WithGroup("req")
	traced := common.WithTraceParent(context.Background(), "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	logger.WarnContext(traced, "stock is low", "sku", "GPU-1")
	logger.ErrorContext(context.Background(), "boom")
	logger.Info("info")
	logger.Debug("debug is below the default level and never exported")

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && (len(sink.get("/v1/metrics")) == 0 || len(sink.get("/v1/logs")) == 0) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	time.Sleep(50 * time.Millisecond)

	byName := map[string]any{}
	for _, body := range sink.get("/v1/metrics") {
		resource := dig(body, "resourceMetrics", 0, "resource", "attributes", 0, "value", "stringValue")
		if resource != "ModularMonolith.Test" {
			t.Fatalf("metrics resource service.name = %v", resource)
		}
		list, _ := dig(body, "resourceMetrics", 0, "scopeMetrics", 0, "metrics").([]any)
		for _, m := range list {
			byName[dig(m, "name").(string)] = m
		}
	}
	if got := dig(byName[common.MetricOutboxDispatched], "sum", "dataPoints", 0, "asInt"); got != "3" {
		t.Fatalf("outbox.dispatched = %v, want 3", got)
	}
	if got := dig(byName[common.MetricOutboxDispatched], "sum", "isMonotonic"); got != true {
		t.Fatalf("outbox.dispatched must be a monotonic sum, got %v", got)
	}
	if got := dig(byName[common.MetricEventBusDelivered], "sum", "dataPoints", 0, "asInt"); got != "7" {
		t.Fatalf("observed eventbus.delivered = %v, want 7", got)
	}
	hist := dig(byName[common.MetricHTTPServerRequestDuration], "histogram", "dataPoints", 0)
	buckets, _ := dig(hist, "bucketCounts").([]any)
	if dig(hist, "count") != "2" || len(buckets) != len(common.HTTPDurationBounds)+1 || buckets[0] != "1" || buckets[len(buckets)-1] != "1" {
		t.Fatalf("unexpected histogram point: %v", hist)
	}
	if unit := dig(byName[common.MetricHTTPServerRequestDuration], "unit"); unit != "s" {
		t.Fatalf("http.server.request.duration unit = %v", unit)
	}

	var records []any
	for _, body := range sink.get("/v1/logs") {
		list, _ := dig(body, "resourceLogs", 0, "scopeLogs", 0, "logRecords").([]any)
		records = append(records, list...)
	}
	if len(records) != 3 {
		t.Fatalf("want 3 exported log records (debug filtered), got %d: %v", len(records), records)
	}
	warn := records[0]
	if dig(warn, "severityText") != "WARN" || dig(warn, "severityNumber") != float64(13) ||
		dig(warn, "traceId") != "4bf92f3577b34da6a3ce929d0e0e4736" || dig(warn, "spanId") != "00f067aa0ba902b7" ||
		dig(warn, "body", "stringValue") != "stock is low" {
		t.Fatalf("unexpected warn record: %v", warn)
	}
	attrs := map[string]any{}
	list, _ := dig(warn, "attributes").([]any)
	for _, a := range list {
		attrs[dig(a, "key").(string)] = dig(a, "value", "stringValue")
	}
	if attrs["module"] != "orders" || attrs["req.sku"] != "GPU-1" {
		t.Fatalf("unexpected warn attributes: %v", attrs)
	}
	if dig(records[1], "severityText") != "ERROR" || dig(records[1], "traceId") != nil || dig(records[2], "severityText") != "INFO" {
		t.Fatalf("unexpected error/info records: %v", records[1:])
	}
}

func TestTelemetryWithoutEndpointIgnoresMetricsAndLogs(t *testing.T) {
	var nilTelemetry *common.Telemetry
	nilTelemetry.Metrics().Add(common.MetricOutboxFailed, 1, nil)
	nilTelemetry.Metrics().Record(common.MetricHTTPServerRequestDuration, 1, nil)
	nilTelemetry.Metrics().Observe(func(func(string, int64, map[string]string)) {})

	disabled := common.NewTelemetry(common.Config{OtelServiceName: "ModularMonolith.Test"})
	logger := slog.New(disabled.LogHandler(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug})))
	logger.WithGroup("a").WithGroup("b").Debug("not exported without an endpoint", "k", "v")
}

func TestTelemetryBatchesLogsAndKeepsAttributesAcrossHandlers(t *testing.T) {
	sink := &otlpSink{bodies: map[string][]map[string]any{}}
	srv := httptest.NewServer(http.HandlerFunc(sink.handler))
	defer srv.Close()

	telemetry := common.NewTelemetry(common.Config{
		OtelServiceName:          "ModularMonolith.Test",
		OtelHttpEndpoint:         srv.URL,
		OtelMetricExportInterval: time.Hour,
	})
	ctx, cancel := context.WithCancel(context.Background())
	telemetry.Start(ctx)

	inner := slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelDebug})
	logger := slog.New(telemetry.LogHandler(inner)).With("module", "inventory").With("worker", "outbox")
	// 64 records fill a batch, which is sent at once instead of waiting for the next tick.
	for i := range 64 {
		logger.Debug("poll", "i", i)
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) && len(sink.get("/v1/logs")) == 0 {
		time.Sleep(5 * time.Millisecond)
	}
	cancel()
	bodies := sink.get("/v1/logs")
	if len(bodies) == 0 {
		t.Fatal("a full batch of logs was not exported")
	}
	first := dig(bodies[0], "resourceLogs", 0, "scopeLogs", 0, "logRecords", 0)
	attrs := map[string]any{}
	list, _ := dig(first, "attributes").([]any)
	for _, a := range list {
		attrs[dig(a, "key").(string)] = dig(a, "value", "stringValue")
	}
	if dig(first, "severityText") != "DEBUG" || dig(first, "severityNumber") != float64(5) ||
		attrs["module"] != "inventory" || attrs["worker"] != "outbox" {
		t.Fatalf("unexpected debug record: %v", first)
	}
}

func TestTelemetryWaitReturnsOnceQueuedSpansAreFlushed(t *testing.T) {
	sink := &otlpSink{bodies: map[string][]map[string]any{}}
	srv := httptest.NewServer(http.HandlerFunc(sink.handler))
	defer srv.Close()

	telemetry := common.NewTelemetry(common.Config{OtelServiceName: "ModularMonolith.Test", OtelHttpEndpoint: srv.URL})
	ctx, cancel := context.WithCancel(context.Background())
	telemetry.Start(ctx)
	now := time.Now().UTC()
	telemetry.RecordSpan("shutdown span", common.SpanKindInternal, "", now, now, nil, "")
	cancel()
	telemetry.Wait(5 * time.Second)

	if spans := sink.get("/v1/traces"); len(spans) != 1 ||
		dig(spans[0], "resourceSpans", 0, "scopeSpans", 0, "spans", 0, "name") != "shutdown span" {
		t.Fatalf("expected the queued span to be exported before Wait returned, got %v", spans)
	}

	disabled := common.NewTelemetry(common.Config{})
	disabled.Start(context.Background())
	disabled.Wait(time.Minute)
	var missing *common.Telemetry
	missing.Wait(time.Minute)
}
