package eventbus

import (
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
)

// IntegrationEvent is implemented by all immutable cross-module integration events.
type IntegrationEvent interface {
	EventID() uuid.UUID
	OccurredOnUTC() time.Time
	EventTypeName() string
}

// BuildTopicName converts an IntegrationEvent type name into a kebab-case topic name.
// Example: "OrderStockReservedIntegrationEvent" -> "order-stock-reserved".
func BuildTopicName(eventTypeName string) string {
	raw := strings.TrimSpace(eventTypeName)
	const suffix = "IntegrationEvent"
	if strings.HasSuffix(raw, suffix) && len(raw) > len(suffix) {
		raw = raw[:len(raw)-len(suffix)]
	}

	var b strings.Builder
	for i, ch := range raw {
		if i > 0 && unicode.IsUpper(ch) {
			b.WriteByte('-')
		}
		b.WriteRune(unicode.ToLower(ch))
	}
	return b.String()
}
