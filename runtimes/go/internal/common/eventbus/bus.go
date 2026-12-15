package eventbus

import (
	"context"
	"fmt"
	"time"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

// Bus publishes integration events to topic subscriptions. It has two transports:
// InMemoryBus (bounded Go channels) and RabbitMQBus (durable broker queues).
type Bus interface {
	Publish(ctx context.Context, evt IntegrationEvent) error
	TransportName() string
	PendingCount(ctx context.Context, subscription string) int
	Start(ctx context.Context)
}

// New builds the transport selected by EventBus__Transport.
func New(cfg common.Config, subs *Subscriptions, dispatcher *Dispatcher, tracer *common.Telemetry) (Bus, error) {
	switch cfg.EventBusTransport {
	case "", "InMemory":
		return NewInMemoryBus(subs, dispatcher, tracer), nil
	case "RabbitMq":
		return NewRabbitMQBus(RabbitMQOptions{URL: cfg.RabbitMQURL, Exchange: cfg.RabbitMQExchange}, subs, dispatcher, tracer), nil
	default:
		return nil, fmt.Errorf("unknown event bus transport %q", cfg.EventBusTransport)
	}
}

func recordPublishSpan(ctx context.Context, tracer *common.Telemetry, transport, topic string, evt IntegrationEvent) string {
	now := time.Now().UTC()
	return tracer.RecordSpan("publish "+topic, common.SpanKindProducer, common.TraceParentFromContext(ctx), now, now, map[string]string{
		"messaging.system":           transport,
		"messaging.destination.name": topic,
		"messaging.message.id":       evt.EventID().String(),
	}, "")
}
