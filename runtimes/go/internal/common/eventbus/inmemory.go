package eventbus

import (
	"context"
	"errors"
	"fmt"
	"sync"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

type envelope struct {
	event       IntegrationEvent
	traceParent string
	receipt     chan bool
}

// InMemoryBus routes each event in O(1) to one bounded Go channel per subscription, read by
// ConsumerConcurrency consumers. Publish returns only after every subscriber has handled the event,
// and fails if any subscriber dead-lettered it, so the outbox keeps the row and retries it later.
type InMemoryBus struct {
	subs       *Subscriptions
	dispatcher *Dispatcher
	tracer     *common.Telemetry

	startOnce sync.Once
	channels  map[string]chan envelope
}

func NewInMemoryBus(subs *Subscriptions, dispatcher *Dispatcher, tracer *common.Telemetry) *InMemoryBus {
	return &InMemoryBus{subs: subs, dispatcher: dispatcher, tracer: tracer}
}

func (b *InMemoryBus) TransportName() string { return "in-memory" }

// Start freezes routing and launches the consumer goroutines of every subscription.
func (b *InMemoryBus) Start(ctx context.Context) {
	b.startOnce.Do(func() {
		b.channels = make(map[string]chan envelope)
		for _, sub := range b.subs.All() {
			ch := make(chan envelope, b.dispatcher.opts.ChannelCapacity)
			b.channels[sub.Name] = ch
			for range b.dispatcher.opts.ConsumerConcurrency {
				go b.consume(ctx, sub, ch)
			}
		}
	})
}

func (b *InMemoryBus) consume(ctx context.Context, sub *Subscription, ch chan envelope) {
	for {
		select {
		case <-ctx.Done():
			return
		case env := <-ch:
			env.receipt <- b.dispatcher.Deliver(ctx, sub, env.event, env.traceParent, b.TransportName())
		}
	}
}

func (b *InMemoryBus) Publish(ctx context.Context, evt IntegrationEvent) error {
	if evt == nil {
		return errors.New("integration event must not be nil")
	}
	if b.channels == nil {
		return errors.New("event bus has not started")
	}

	topic := BuildTopicName(evt.EventTypeName())
	b.dispatcher.recordPublished(topic)
	subs := b.subs.ForTopic(topic)
	if len(subs) == 0 {
		return nil
	}

	env := envelope{
		event:       evt,
		traceParent: recordPublishSpan(ctx, b.tracer, b.TransportName(), topic, evt),
		receipt:     make(chan bool, len(subs)),
	}
	for _, sub := range subs {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case b.channels[sub.Name] <- env:
		}
	}

	failed := 0
	for range subs {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case ok := <-env.receipt:
			if !ok {
				failed++
			}
		}
	}
	if failed > 0 {
		return fmt.Errorf("%d subscriber(s) of %s dead-lettered event %s", failed, topic, evt.EventID())
	}
	return nil
}

func (b *InMemoryBus) PendingCount(_ context.Context, subscription string) int {
	return len(b.channels[subscription])
}
