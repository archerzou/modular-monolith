package common

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

// ParseW3CTraceParent parses "00-<32hex>-<16hex>-<2hex>" and returns (traceID, spanID, ok).
func ParseW3CTraceParent(tp string) (string, string, bool) {
	parts := strings.Split(strings.TrimSpace(tp), "-")
	if len(parts) != 4 || len(parts[1]) != 32 || len(parts[2]) != 16 {
		return "", "", false
	}
	if _, err := hex.DecodeString(parts[1]); err != nil {
		return "", "", false
	}
	if _, err := hex.DecodeString(parts[2]); err != nil {
		return "", "", false
	}
	// Reject all-zero trace or span IDs per W3C spec.
	if parts[1] == strings.Repeat("0", 32) || parts[2] == strings.Repeat("0", 16) {
		return "", "", false
	}
	return strings.ToLower(parts[1]), strings.ToLower(parts[2]), true
}

func randomHex(byteLen int) string {
	b := make([]byte, byteLen)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

// GenerateChildOrRootTraceParent creates a W3C traceparent inheriting traceID if valid, or generating a new root trace.
func GenerateChildOrRootTraceParent(incoming string) (traceID, parentSpanID, spanID, newTraceParent string) {
	if tid, pid, ok := ParseW3CTraceParent(incoming); ok {
		sid := randomHex(8)
		return tid, pid, sid, fmt.Sprintf("00-%s-%s-01", tid, sid)
	}
	tid := randomHex(16)
	sid := randomHex(8)
	return tid, "", sid, fmt.Sprintf("00-%s-%s-01", tid, sid)
}

type otlpSpan struct {
	TraceID           string          `json:"traceId"`
	SpanID            string          `json:"spanId"`
	ParentSpanID      string          `json:"parentSpanId,omitempty"`
	Name              string          `json:"name"`
	Kind              int             `json:"kind"`
	StartTimeUnixNano string          `json:"startTimeUnixNano"`
	EndTimeUnixNano   string          `json:"endTimeUnixNano"`
	Attributes        []otlpKeyValue  `json:"attributes,omitempty"`
	Status            *otlpSpanStatus `json:"status,omitempty"`
}

type otlpSpanStatus struct {
	Code    int    `json:"code"`
	Message string `json:"message,omitempty"`
}

type otlpKeyValue struct {
	Key   string       `json:"key"`
	Value otlpAnyValue `json:"value"`
}

type otlpAnyValue struct {
	StringValue string `json:"stringValue"`
}

type otlpResource struct {
	Attributes []otlpKeyValue `json:"attributes"`
}

type otlpScope struct {
	Name string `json:"name"`
}

const telemetryScope = "ModularMonolith.Go.Telemetry"

// Telemetry ships traces, metrics and logs to an OTLP/HTTP collector (/v1/traces, /v1/metrics, /v1/logs)
// as OTLP JSON. Without an endpoint every method is a cheap no-op apart from trace-context bookkeeping.
type Telemetry struct {
	serviceName     string
	baseURL         string
	displayEndpoint string
	spans           chan otlpSpan
	logs            chan otlpLogRecord
	metrics         *Metrics
	metricInterval  time.Duration
	client          *http.Client
	stopped         chan struct{}
}

func NewTelemetry(cfg Config) *Telemetry {
	displayEndpoint := cfg.OtelHttpEndpoint
	if displayEndpoint == "" {
		displayEndpoint = cfg.OtelEndpoint
	}

	httpBase := cfg.OtelHttpEndpoint
	if httpBase == "" && cfg.OtelEndpoint != "" && !strings.EqualFold(cfg.OtelProtocol, "grpc") {
		httpBase = cfg.OtelEndpoint
	}
	httpBase = strings.TrimSuffix(strings.TrimRight(httpBase, "/"), "/v1/traces")

	return &Telemetry{
		serviceName:     cfg.OtelServiceName,
		baseURL:         httpBase,
		displayEndpoint: displayEndpoint,
		spans:           make(chan otlpSpan, 2048),
		logs:            make(chan otlpLogRecord, 2048),
		metrics:         NewMetrics(),
		metricInterval:  cfg.OtelMetricExportInterval,
		client:          &http.Client{Timeout: 3 * time.Second},
		stopped:         make(chan struct{}),
	}
}

func (t *Telemetry) Enabled() bool {
	return t.displayEndpoint != ""
}

// Exporting reports whether an OTLP/HTTP endpoint is configured. Hot paths check it before they build span
// names and attributes that would otherwise be thrown away.
func (t *Telemetry) Exporting() bool {
	return t != nil && t.baseURL != ""
}

func (t *Telemetry) DisplayEndpoint() *string {
	if t.displayEndpoint == "" {
		return nil
	}
	s := t.displayEndpoint
	return &s
}

// Metrics returns the instrument registry, or nil when nothing is exported. A nil registry ignores every
// call, so callers can record unconditionally.
func (t *Telemetry) Metrics() *Metrics {
	if !t.Exporting() {
		return nil
	}
	return t.metrics
}

// Start runs the export loop until ctx is cancelled, then flushes every signal once more.
func (t *Telemetry) Start(ctx context.Context) {
	if !t.Exporting() {
		close(t.stopped)
		return
	}
	interval := t.metricInterval
	if interval <= 0 {
		interval = time.Minute
	}
	go func() {
		defer close(t.stopped)
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		metricTicker := time.NewTicker(interval)
		defer metricTicker.Stop()

		spans := make([]otlpSpan, 0, 64)
		logs := make([]otlpLogRecord, 0, 64)
		flush := func() {
			if len(spans) > 0 {
				t.exportSpans(spans)
				spans = make([]otlpSpan, 0, 64)
			}
			if len(logs) > 0 {
				t.exportLogs(logs)
				logs = make([]otlpLogRecord, 0, 64)
			}
		}

		for {
			select {
			case <-ctx.Done():
				spans = drain(t.spans, spans)
				logs = drain(t.logs, logs)
				flush()
				t.exportMetrics()
				return
			case s := <-t.spans:
				spans = append(spans, s)
				if len(spans) >= 64 {
					flush()
				}
			case l := <-t.logs:
				logs = append(logs, l)
				if len(logs) >= 64 {
					flush()
				}
			case <-ticker.C:
				flush()
			case <-metricTicker.C:
				t.exportMetrics()
			}
		}
	}()
}

// Wait blocks until the export loop has flushed after its context was cancelled, or until timeout passes.
func (t *Telemetry) Wait(timeout time.Duration) {
	if t == nil {
		return
	}
	select {
	case <-t.stopped:
	case <-time.After(timeout):
	}
}

// drain appends every item already queued on ch without waiting for more.
func drain[T any](ch chan T, items []T) []T {
	for {
		select {
		case item := <-ch:
			items = append(items, item)
		default:
			return items
		}
	}
}

// RecordSpan records an OTLP span linked to parentTraceParent and returns the child W3C traceparent.
func (t *Telemetry) RecordSpan(
	name string,
	kind int,
	parentTraceParent string,
	startUTC, endUTC time.Time,
	attrs map[string]string,
	errMsg string,
) string {
	tid, pid, sid, childTP := GenerateChildOrRootTraceParent(parentTraceParent)
	if !t.Exporting() {
		return childTP
	}

	status := &otlpSpanStatus{Code: 1}
	if errMsg != "" {
		status = &otlpSpanStatus{Code: 2, Message: errMsg}
	}
	if endUTC.Before(startUTC) {
		endUTC = startUTC
	}

	span := otlpSpan{
		TraceID:           tid,
		SpanID:            sid,
		ParentSpanID:      pid,
		Name:              name,
		Kind:              kind,
		StartTimeUnixNano: strconv.FormatInt(startUTC.UnixNano(), 10),
		EndTimeUnixNano:   strconv.FormatInt(endUTC.UnixNano(), 10),
		Attributes:        keyValues(attrs),
		Status:            status,
	}

	select {
	case t.spans <- span:
	default:
	}
	return childTP
}

func (t *Telemetry) resource() otlpResource {
	return otlpResource{Attributes: []otlpKeyValue{
		{Key: "service.name", Value: otlpAnyValue{StringValue: t.serviceName}},
		{Key: "telemetry.sdk.language", Value: otlpAnyValue{StringValue: "go"}},
	}}
}

func (t *Telemetry) exportSpans(spans []otlpSpan) {
	t.post("/v1/traces", map[string]any{
		"resourceSpans": []map[string]any{{
			"resource":   t.resource(),
			"scopeSpans": []map[string]any{{"scope": otlpScope{Name: telemetryScope}, "spans": spans}},
		}},
	})
}

func (t *Telemetry) exportLogs(records []otlpLogRecord) {
	t.post("/v1/logs", map[string]any{
		"resourceLogs": []map[string]any{{
			"resource":  t.resource(),
			"scopeLogs": []map[string]any{{"scope": otlpScope{Name: telemetryScope}, "logRecords": records}},
		}},
	})
}

func (t *Telemetry) exportMetrics() {
	metrics := t.metrics.collect(time.Now())
	if len(metrics) == 0 {
		return
	}
	t.post("/v1/metrics", map[string]any{
		"resourceMetrics": []map[string]any{{
			"resource":     t.resource(),
			"scopeMetrics": []map[string]any{{"scope": otlpScope{Name: telemetryScope}, "metrics": metrics}},
		}},
	})
}

func (t *Telemetry) post(path string, payload any) {
	body, err := json.Marshal(payload)
	if err != nil {
		return
	}
	req, err := http.NewRequest(http.MethodPost, t.baseURL+path, bytes.NewReader(body))
	if err != nil {
		return
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := t.client.Do(req)
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}

func keyValues(attrs map[string]string) []otlpKeyValue {
	if len(attrs) == 0 {
		return nil
	}
	keys := make([]string, 0, len(attrs))
	for k := range attrs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	kv := make([]otlpKeyValue, 0, len(keys))
	for _, k := range keys {
		kv = append(kv, otlpKeyValue{Key: k, Value: otlpAnyValue{StringValue: attrs[k]}})
	}
	return kv
}
