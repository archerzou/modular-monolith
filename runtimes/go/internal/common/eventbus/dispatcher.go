package eventbus

import (
	"context"
	"fmt"
	"log/slog"
	"runtime/debug"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

// Options configures channel capacity, the retry policy and the consumer concurrency shared by every transport.
type Options struct {
	ChannelCapacity     int
	MaxDeliveryAttempts int
	InitialRetryDelayMs int
	// ConsumerConcurrency is how many deliveries of one subscription are handled at the same time; below 1 means 1.
	ConsumerConcurrency int
}

// DeadLetterItem is a delivery that used up its attempts on one subscription.
type DeadLetterItem struct {
	ID               uuid.UUID `json:"id"`
	EventID          uuid.UUID `json:"eventId"`
	TopicName        string    `json:"topicName"`
	SubscriptionName string    `json:"subscriptionName"`
	ErrorMessage     string    `json:"errorMessage"`
	Attempts         int       `json:"attempts"`
	FailedAtUTC      time.Time `json:"failedAtUtc"`
}

type deadLetterKey struct {
	eventID      uuid.UUID
	subscription string
}

type storedDeadLetter struct {
	item         DeadLetterItem
	subscription *Subscription
	event        IntegrationEvent
}

// Dispatcher runs one subscription's handler for one event, for every transport: retries with
// exponential backoff, consumer spans, delivery counters and the dead-letter list.
type Dispatcher struct {
	opts   Options
	tracer *common.Telemetry

	inFlight  atomic.Int64
	published atomic.Int64

	mu          sync.Mutex
	deadLetters map[deadLetterKey]storedDeadLetter
}

func NewDispatcher(opts Options, tracer *common.Telemetry) *Dispatcher {
	opts.MaxDeliveryAttempts = max(1, opts.MaxDeliveryAttempts)
	opts.InitialRetryDelayMs = max(1, opts.InitialRetryDelayMs)
	opts.ChannelCapacity = max(16, opts.ChannelCapacity)
	opts.ConsumerConcurrency = max(1, opts.ConsumerConcurrency)
	return &Dispatcher{opts: opts, tracer: tracer, deadLetters: make(map[deadLetterKey]storedDeadLetter)}
}

func (d *Dispatcher) recordPublished(topic string) {
	d.published.Add(1)
	d.tracer.Metrics().Add(common.MetricEventBusPublished, 1, map[string]string{"topic": topic})
}

func (d *Dispatcher) count(name string, sub *Subscription) {
	d.tracer.Metrics().Add(name, 1, map[string]string{"topic": sub.TopicName, "subscription": sub.Name})
}

// Deliver returns true once the handler succeeds, or false after the last attempt is dead-lettered.
func (d *Dispatcher) Deliver(ctx context.Context, sub *Subscription, evt IntegrationEvent, traceParent, transport string) bool {
	d.inFlight.Add(1)
	defer d.inFlight.Add(-1)

	key := deadLetterKey{eventID: evt.EventID(), subscription: sub.Name}
	for attempt := 1; ; attempt++ {
		start := time.Now().UTC()
		err := handleRecovering(common.WithTraceParent(ctx, traceParent), sub, evt)
		errText := ""
		if err != nil {
			errText = err.Error()
		}
		d.tracer.RecordSpan("process "+sub.Name, common.SpanKindConsumer, traceParent, start, time.Now().UTC(), map[string]string{
			"messaging.system":              transport,
			"messaging.destination.name":    sub.TopicName,
			"messaging.consumer.group.name": sub.Name,
			"messaging.message.id":          evt.EventID().String(),
			"messaging.delivery.attempt":    strconv.Itoa(attempt),
		}, errText)

		if err == nil {
			d.mu.Lock()
			delete(d.deadLetters, key)
			d.mu.Unlock()
			sub.delivered.Add(1)
			d.count(common.MetricEventBusDelivered, sub)
			return true
		}
		if ctx.Err() != nil {
			return false
		}
		if attempt >= d.opts.MaxDeliveryAttempts {
			slog.ErrorContext(ctx, "subscription exhausted its attempts; dead-lettered",
				"subscription", sub.Name, "eventId", evt.EventID(), "attempts", attempt, "error", err)
			d.recordDeadLetter(key, sub, evt, attempt, err)
			sub.deadLettered.Add(1)
			d.count(common.MetricEventBusDeadLettered, sub)
			return false
		}

		backoff := time.Duration(d.opts.InitialRetryDelayMs) * time.Millisecond * time.Duration(1<<(attempt-1))
		slog.WarnContext(ctx, "subscription failed; retrying",
			"subscription", sub.Name, "eventId", evt.EventID(), "attempt", attempt, "backoff", backoff, "error", err)
		sub.retried.Add(1)
		d.count(common.MetricEventBusRetried, sub)
		select {
		case <-ctx.Done():
			return false
		case <-time.After(backoff):
		}
	}
}

// handleRecovering runs the subscription's handler and turns a panic into an error, so it is retried and
// dead-lettered like any other failure instead of ending the process.
func handleRecovering(ctx context.Context, sub *Subscription, evt IntegrationEvent) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.ErrorContext(ctx, "subscription handler panicked",
				"subscription", sub.Name, "eventId", evt.EventID(), "panic", recovered, "stack", string(debug.Stack()))
			err = fmt.Errorf("subscription %s panicked: %v", sub.Name, recovered)
		}
	}()
	return sub.Handle(ctx, evt)
}

func (d *Dispatcher) recordDeadLetter(key deadLetterKey, sub *Subscription, evt IntegrationEvent, attempts int, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	// A redelivery that fails again keeps the existing id, so it stays stable for replay.
	id := uuid.Must(uuid.NewV7())
	if existing, ok := d.deadLetters[key]; ok {
		id = existing.item.ID
	}
	d.deadLetters[key] = storedDeadLetter{
		item: DeadLetterItem{
			ID:               id,
			EventID:          evt.EventID(),
			TopicName:        sub.TopicName,
			SubscriptionName: sub.Name,
			ErrorMessage:     err.Error(),
			Attempts:         attempts,
			FailedAtUTC:      time.Now().UTC(),
		},
		subscription: sub,
		event:        evt,
	}
}

func (d *Dispatcher) deadLetterList() []DeadLetterItem {
	d.mu.Lock()
	defer d.mu.Unlock()
	items := make([]DeadLetterItem, 0, len(d.deadLetters))
	for _, s := range d.deadLetters {
		items = append(items, s.item)
	}
	return items
}

func (d *Dispatcher) replay(ctx context.Context, id uuid.UUID, transport string) bool {
	d.mu.Lock()
	var found *storedDeadLetter
	for _, s := range d.deadLetters {
		if s.item.ID == id {
			found = &s
			break
		}
	}
	d.mu.Unlock()
	if found == nil {
		return false
	}
	d.Deliver(ctx, found.subscription, found.event, "", transport)
	return true
}
