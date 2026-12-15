package common

import (
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Instrument names. Every runtime emits the same ones as the .NET reference.
const (
	MetricHTTPServerRequestDuration = "http.server.request.duration"
	MetricOutboxDispatched          = "outbox.dispatched"
	MetricOutboxFailed              = "outbox.failed"
	MetricEventBusPublished         = "eventbus.published"
	MetricEventBusDelivered         = "eventbus.delivered"
	MetricEventBusRetried           = "eventbus.retried"
	MetricEventBusDeadLettered      = "eventbus.dead_lettered"
)

// HTTPDurationBounds are the OpenTelemetry semantic-convention buckets for http.server.request.duration (seconds).
var HTTPDurationBounds = []float64{0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10}

var metricUnits = map[string]string{
	MetricHTTPServerRequestDuration: "s",
	MetricOutboxDispatched:          "{message}",
	MetricOutboxFailed:              "{message}",
	MetricEventBusPublished:         "{event}",
	MetricEventBusDelivered:         "{delivery}",
	MetricEventBusRetried:           "{delivery}",
	MetricEventBusDeadLettered:      "{delivery}",
}

type counterPoint struct {
	attrs map[string]string
	value int64
}

type histogramPoint struct {
	attrs   map[string]string
	count   uint64
	sum     float64
	buckets []uint64
}

// Metrics holds cumulative counters and histograms, exported as OTLP sums and histograms.
// Observers report counters that already live elsewhere (the event bus counters) at export time.
type Metrics struct {
	mu         sync.Mutex
	start      time.Time
	counters   map[string]map[string]*counterPoint
	histograms map[string]map[string]*histogramPoint
	observers  []func(report func(name string, value int64, attrs map[string]string))
}

func NewMetrics() *Metrics {
	return &Metrics{
		start:      time.Now(),
		counters:   map[string]map[string]*counterPoint{},
		histograms: map[string]map[string]*histogramPoint{},
	}
}

func attrKey(attrs map[string]string) string {
	keys := make([]string, 0, len(attrs))
	for k := range attrs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(attrs[k])
		b.WriteByte(';')
	}
	return b.String()
}

// Add increments a monotonic counter. A nil registry ignores the call.
func (m *Metrics) Add(name string, delta int64, attrs map[string]string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	points, ok := m.counters[name]
	if !ok {
		points = map[string]*counterPoint{}
		m.counters[name] = points
	}
	key := attrKey(attrs)
	p, ok := points[key]
	if !ok {
		p = &counterPoint{attrs: attrs}
		points[key] = p
	}
	p.value += delta
}

// Record adds one measurement to an explicit-bucket histogram (HTTPDurationBounds).
func (m *Metrics) Record(name string, value float64, attrs map[string]string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	points, ok := m.histograms[name]
	if !ok {
		points = map[string]*histogramPoint{}
		m.histograms[name] = points
	}
	key := attrKey(attrs)
	p, ok := points[key]
	if !ok {
		p = &histogramPoint{attrs: attrs, buckets: make([]uint64, len(HTTPDurationBounds)+1)}
		points[key] = p
	}
	p.count++
	p.sum += value
	p.buckets[sort.SearchFloat64s(HTTPDurationBounds, value)]++
}

// Observe registers a callback that reports cumulative counter values at every export.
func (m *Metrics) Observe(observer func(report func(name string, value int64, attrs map[string]string))) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.observers = append(m.observers, observer)
}

// collect renders every instrument as OTLP JSON metrics with cumulative temporality.
func (m *Metrics) collect(now time.Time) []map[string]any {
	m.mu.Lock()
	observers := append([]func(func(string, int64, map[string]string)){}, m.observers...)
	m.mu.Unlock()

	observed := map[string][]counterPoint{}
	for _, observe := range observers {
		observe(func(name string, value int64, attrs map[string]string) {
			observed[name] = append(observed[name], counterPoint{attrs: attrs, value: value})
		})
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	start := strconv.FormatInt(m.start.UnixNano(), 10)
	ts := strconv.FormatInt(now.UnixNano(), 10)

	for name, points := range m.counters {
		for _, p := range points {
			observed[name] = append(observed[name], *p)
		}
	}

	names := make([]string, 0, len(observed)+len(m.histograms))
	for name := range observed {
		names = append(names, name)
	}
	for name := range m.histograms {
		names = append(names, name)
	}
	sort.Strings(names)

	out := make([]map[string]any, 0, len(names))
	for _, name := range names {
		if points, ok := observed[name]; ok {
			dataPoints := make([]map[string]any, 0, len(points))
			for _, p := range points {
				dataPoints = append(dataPoints, map[string]any{
					"attributes":        keyValues(p.attrs),
					"startTimeUnixNano": start,
					"timeUnixNano":      ts,
					"asInt":             strconv.FormatInt(p.value, 10),
				})
			}
			out = append(out, map[string]any{
				"name": name,
				"unit": metricUnits[name],
				"sum":  map[string]any{"aggregationTemporality": 2, "isMonotonic": true, "dataPoints": dataPoints},
			})
			continue
		}
		dataPoints := make([]map[string]any, 0, len(m.histograms[name]))
		for _, p := range m.histograms[name] {
			buckets := make([]string, len(p.buckets))
			for i, c := range p.buckets {
				buckets[i] = strconv.FormatUint(c, 10)
			}
			dataPoints = append(dataPoints, map[string]any{
				"attributes":        keyValues(p.attrs),
				"startTimeUnixNano": start,
				"timeUnixNano":      ts,
				"count":             strconv.FormatUint(p.count, 10),
				"sum":               p.sum,
				"bucketCounts":      buckets,
				"explicitBounds":    HTTPDurationBounds,
			})
		}
		out = append(out, map[string]any{
			"name":      name,
			"unit":      metricUnits[name],
			"histogram": map[string]any{"aggregationTemporality": 2, "dataPoints": dataPoints},
		})
	}
	return out
}
