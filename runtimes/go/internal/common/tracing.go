package common

import (
	"context"
	"strings"
)

const (
	SpanKindInternal = 1
	SpanKindServer   = 2
	SpanKindClient   = 3
	SpanKindProducer = 4
	SpanKindConsumer = 5
)

type traceParentKey struct{}

// WithTraceParent attaches a W3C traceparent string to a context.
func WithTraceParent(ctx context.Context, traceParent string) context.Context {
	if strings.TrimSpace(traceParent) == "" {
		return ctx
	}
	return context.WithValue(ctx, traceParentKey{}, traceParent)
}

// TraceParentFromContext extracts a W3C traceparent string from a context if present.
func TraceParentFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	if v, ok := ctx.Value(traceParentKey{}).(string); ok {
		return v
	}
	return ""
}
