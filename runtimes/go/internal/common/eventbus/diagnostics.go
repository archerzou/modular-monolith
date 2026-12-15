package eventbus

import (
	"context"
	"sort"
	"time"

	"github.com/google/uuid"
)

// TopicSubscriptionTelemetry reports one subscription's counters.
type TopicSubscriptionTelemetry struct {
	TopicName         string `json:"topicName"`
	EventTypeName     string `json:"eventTypeName"`
	SubscriptionName  string `json:"subscriptionName"`
	HandlerTypeName   string `json:"handlerTypeName"`
	PendingMessages   int    `json:"pendingMessages"`
	DeliveredCount    int64  `json:"deliveredCount"`
	RetriedCount      int64  `json:"retriedCount"`
	DeadLetteredCount int64  `json:"deadLetteredCount"`
}

// Snapshot is the anonymous-safe view: counters and subscriptions, no error text.
type Snapshot struct {
	Transport         string                       `json:"transport"`
	TotalPublished    int64                        `json:"totalPublished"`
	TotalDelivered    int64                        `json:"totalDelivered"`
	TotalRetried      int64                        `json:"totalRetried"`
	TotalDeadLettered int64                        `json:"totalDeadLettered"`
	ActiveInFlight    int64                        `json:"activeInFlight"`
	Subscriptions     []TopicSubscriptionTelemetry `json:"subscriptions"`
}

// Diagnostics reads the dispatcher and the selected transport for the system endpoints and tests.
type Diagnostics struct {
	bus        Bus
	subs       *Subscriptions
	dispatcher *Dispatcher
}

func NewDiagnostics(bus Bus, subs *Subscriptions, dispatcher *Dispatcher) *Diagnostics {
	return &Diagnostics{bus: bus, subs: subs, dispatcher: dispatcher}
}

func (d *Diagnostics) Snapshot(ctx context.Context) Snapshot {
	snap := Snapshot{
		Transport:      d.bus.TransportName(),
		TotalPublished: d.dispatcher.published.Load(),
		ActiveInFlight: d.dispatcher.inFlight.Load(),
		Subscriptions:  make([]TopicSubscriptionTelemetry, 0),
	}
	for _, sub := range d.subs.All() {
		row := TopicSubscriptionTelemetry{
			TopicName:         sub.TopicName,
			EventTypeName:     sub.EventTypeName,
			SubscriptionName:  sub.Name,
			HandlerTypeName:   sub.HandlerTypeName,
			PendingMessages:   d.bus.PendingCount(ctx, sub.Name),
			DeliveredCount:    sub.delivered.Load(),
			RetriedCount:      sub.retried.Load(),
			DeadLetteredCount: sub.deadLettered.Load(),
		}
		snap.TotalDelivered += row.DeliveredCount
		snap.TotalRetried += row.RetriedCount
		snap.TotalDeadLettered += row.DeadLetteredCount
		snap.Subscriptions = append(snap.Subscriptions, row)
	}
	return snap
}

// DeadLetters lists dead-lettered deliveries, newest first.
func (d *Diagnostics) DeadLetters() []DeadLetterItem {
	items := d.dispatcher.deadLetterList()
	sort.Slice(items, func(i, j int) bool { return items[i].FailedAtUTC.After(items[j].FailedAtUTC) })
	return items
}

// ReplayDeadLetter runs the dead-lettered delivery's handler again in this process.
func (d *Diagnostics) ReplayDeadLetter(ctx context.Context, id uuid.UUID) bool {
	return d.dispatcher.replay(ctx, id, d.bus.TransportName())
}

// WaitForIdle waits until no handler runs and no subscription has pending messages.
func (d *Diagnostics) WaitForIdle(ctx context.Context, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if d.isIdle(ctx) {
			if !sleep(ctx, 20*time.Millisecond) {
				return false
			}
			if d.isIdle(ctx) {
				return true
			}
		}
		if !sleep(ctx, 15*time.Millisecond) {
			return false
		}
	}
	return false
}

func (d *Diagnostics) isIdle(ctx context.Context) bool {
	if d.dispatcher.inFlight.Load() > 0 {
		return false
	}
	for _, sub := range d.subs.All() {
		if d.bus.PendingCount(ctx, sub.Name) > 0 {
			return false
		}
	}
	return true
}

func sleep(ctx context.Context, d time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(d):
		return true
	}
}
