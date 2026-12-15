package eventbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"sync/atomic"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

// RabbitMQOptions configures the broker connection.
type RabbitMQOptions struct {
	URL      string
	Exchange string
}

// RabbitMQBus publishes to a durable topic exchange (routing key = topic) and consumes one durable
// queue per subscription with prefetch = ConsumerConcurrency. Failed deliveries are nacked into a
// per-subscription dead-letter queue.
type RabbitMQBus struct {
	opts       RabbitMQOptions
	subs       *Subscriptions
	dispatcher *Dispatcher
	tracer     *common.Telemetry

	mu      sync.Mutex
	conn    *amqp.Connection
	publish *amqp.Channel
	inspect *amqp.Channel
	unacked map[string]*atomic.Int64

	startOnce sync.Once
}

func NewRabbitMQBus(opts RabbitMQOptions, subs *Subscriptions, dispatcher *Dispatcher, tracer *common.Telemetry) *RabbitMQBus {
	return &RabbitMQBus{opts: opts, subs: subs, dispatcher: dispatcher, tracer: tracer, unacked: make(map[string]*atomic.Int64)}
}

func (b *RabbitMQBus) TransportName() string { return "rabbitmq" }

func (b *RabbitMQBus) deadLetterExchange() string { return b.opts.Exchange + ".dead-letter" }

// Start connects in the background, declares the topology and keeps the consumers running across reconnects.
func (b *RabbitMQBus) Start(ctx context.Context) {
	b.startOnce.Do(func() {
		for _, sub := range b.subs.All() {
			b.unacked[sub.Name] = &atomic.Int64{}
		}
		go b.supervise(ctx)
	})
}

func (b *RabbitMQBus) supervise(ctx context.Context) {
	// Every failure waits 2s before the next attempt, so a broker that keeps refusing is not hammered.
	retryLater := func() bool {
		select {
		case <-ctx.Done():
			return false
		case <-time.After(2 * time.Second):
			return true
		}
	}
	for ctx.Err() == nil {
		conn, err := b.connect()
		if err != nil {
			slog.WarnContext(ctx, "RabbitMQ is unreachable; retrying in 2s", "error", err)
			if !retryLater() {
				return
			}
			continue
		}

		closed := conn.NotifyClose(make(chan *amqp.Error, 1))
		consuming := true
		for _, sub := range b.subs.All() {
			if err := b.consume(ctx, conn, sub); err != nil {
				slog.ErrorContext(ctx, "RabbitMQ consumer failed to start; retrying in 2s", "subscription", sub.Name, "error", err)
				_ = conn.Close()
				consuming = false
				break
			}
		}
		if consuming {
			slog.InfoContext(ctx, "RabbitMQ event bus consuming", "subscriptions", len(b.subs.All()), "exchange", b.opts.Exchange)
		}

		select {
		case <-ctx.Done():
			_ = conn.Close()
			return
		case err := <-closed:
			slog.WarnContext(ctx, "RabbitMQ connection closed; reconnecting in 2s", "error", err)
		}
		if !retryLater() {
			return
		}
	}
}

func (b *RabbitMQBus) connect() (*amqp.Connection, error) {
	b.mu.Lock()
	defer b.mu.Unlock()

	conn, err := amqp.DialConfig(b.opts.URL, amqp.Config{Properties: amqp.Table{"connection_name": "modular-monolith"}})
	if err != nil {
		return nil, err
	}
	publish, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	if err := publish.Confirm(false); err != nil {
		_ = conn.Close()
		return nil, err
	}
	// Publish only after every subscription queue exists, so no event is routed to nowhere.
	if err := b.declareTopology(publish); err != nil {
		_ = conn.Close()
		return nil, err
	}
	inspect, err := conn.Channel()
	if err != nil {
		_ = conn.Close()
		return nil, err
	}
	b.conn, b.publish, b.inspect = conn, publish, inspect
	return conn, nil
}

func (b *RabbitMQBus) declareTopology(ch *amqp.Channel) error {
	if err := ch.ExchangeDeclare(b.opts.Exchange, amqp.ExchangeTopic, true, false, false, false, nil); err != nil {
		return err
	}
	if err := ch.ExchangeDeclare(b.deadLetterExchange(), amqp.ExchangeDirect, true, false, false, false, nil); err != nil {
		return err
	}
	for _, sub := range b.subs.All() {
		deadLetterQueue := sub.Name + ".dead-letter"
		if _, err := ch.QueueDeclare(deadLetterQueue, true, false, false, false, nil); err != nil {
			return err
		}
		if err := ch.QueueBind(deadLetterQueue, sub.Name, b.deadLetterExchange(), false, nil); err != nil {
			return err
		}
		args := amqp.Table{"x-dead-letter-exchange": b.deadLetterExchange(), "x-dead-letter-routing-key": sub.Name}
		if _, err := ch.QueueDeclare(sub.Name, true, false, false, false, args); err != nil {
			return err
		}
		if err := ch.QueueBind(sub.Name, sub.TopicName, b.opts.Exchange, false, nil); err != nil {
			return err
		}
	}
	return nil
}

func (b *RabbitMQBus) consume(ctx context.Context, conn *amqp.Connection, sub *Subscription) error {
	ch, err := conn.Channel()
	if err != nil {
		return err
	}
	concurrency := b.dispatcher.opts.ConsumerConcurrency
	if err := ch.Qos(concurrency, 0, false); err != nil {
		return err
	}
	deliveries, err := ch.Consume(sub.Name, "", false, false, false, false, nil)
	if err != nil {
		return err
	}
	// The broker hands out at most prefetch unacked deliveries, one per handler goroutine; each is
	// acked on its own once its handler commits. The client serializes the frames of one channel.
	for range concurrency {
		go func() {
			for d := range deliveries {
				b.handle(ctx, sub, d)
			}
		}()
	}
	return nil
}

func (b *RabbitMQBus) handle(ctx context.Context, sub *Subscription, d amqp.Delivery) {
	unacked := b.unacked[sub.Name]
	unacked.Add(1)
	defer unacked.Add(-1)

	delivered := false
	evt, err := sub.Decode(d.Body)
	if err != nil {
		slog.ErrorContext(ctx, "unreadable message; dead-lettered", "subscription", sub.Name, "error", err)
	} else {
		traceParent, _ := d.Headers["traceparent"].(string)
		delivered = b.dispatcher.Deliver(ctx, sub, evt, traceParent, b.TransportName())
	}

	if !delivered && ctx.Err() != nil {
		// Shutting down, not a failed delivery: leave it unacked so the broker hands it out again
		// instead of moving it to the dead-letter queue.
		return
	}
	if delivered {
		err = d.Ack(false)
	} else {
		err = d.Nack(false, false)
	}
	if err != nil {
		slog.WarnContext(ctx, "RabbitMQ acknowledgement failed; the broker will redeliver", "subscription", sub.Name, "error", err)
	}
}

// Publish waits for the broker's publisher confirm, so an error leaves the outbox row pending.
func (b *RabbitMQBus) Publish(ctx context.Context, evt IntegrationEvent) error {
	if evt == nil {
		return errors.New("integration event must not be nil")
	}
	topic := BuildTopicName(evt.EventTypeName())
	b.dispatcher.recordPublished(topic)

	body, err := json.Marshal(evt)
	if err != nil {
		return err
	}
	msg := amqp.Publishing{
		MessageId:    evt.EventID().String(),
		Type:         topic,
		ContentType:  "application/json",
		DeliveryMode: amqp.Persistent,
		Timestamp:    time.Now().UTC(),
		Headers:      amqp.Table{"traceparent": recordPublishSpan(ctx, b.tracer, b.TransportName(), topic, evt)},
		Body:         body,
	}

	if err := b.waitConnected(ctx, 10*time.Second); err != nil {
		return err
	}
	// The lock only guards the channel pointer against a reconnect. The client serializes concurrent
	// publishes on the channel and matches each confirm to its publish, so the outbox workers do not
	// wait for one another's broker round trip.
	b.mu.Lock()
	publish := b.publish
	b.mu.Unlock()
	if publish == nil || publish.IsClosed() {
		return errors.New("RabbitMQ is not connected")
	}
	confirm, err := publish.PublishWithDeferredConfirmWithContext(ctx, b.opts.Exchange, topic, false, false, msg)
	if err != nil {
		return err
	}
	acked, err := confirm.WaitContext(ctx)
	if err != nil {
		return err
	}
	if !acked {
		return fmt.Errorf("RabbitMQ rejected event %s", evt.EventID())
	}
	return nil
}

// waitConnected gives a starting or reconnecting bus a moment before a publish fails.
func (b *RabbitMQBus) waitConnected(ctx context.Context, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		b.mu.Lock()
		connected := b.publish != nil && !b.publish.IsClosed()
		b.mu.Unlock()
		if connected {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("RabbitMQ is not connected")
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// PendingCount is the subscription queue's ready messages plus the ones this process holds unacked.
func (b *RabbitMQBus) PendingCount(_ context.Context, subscription string) int {
	pending := 0
	if counter, ok := b.unacked[subscription]; ok {
		pending = int(counter.Load())
	}

	b.mu.Lock()
	defer b.mu.Unlock()
	if b.inspect == nil || b.inspect.IsClosed() {
		return pending
	}
	queue, err := b.inspect.QueueDeclarePassive(subscription, true, false, false, false, nil)
	if err != nil {
		return pending
	}
	return pending + queue.Messages
}
