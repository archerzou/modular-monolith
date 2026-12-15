package eventbus_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	amqp "github.com/rabbitmq/amqp091-go"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
)

type stockReserved struct {
	ID       uuid.UUID `json:"id"`
	Occurred time.Time `json:"occurredOnUtc"`
	OrderID  uuid.UUID `json:"orderId"`
}

func (e stockReserved) EventID() uuid.UUID       { return e.ID }
func (e stockReserved) OccurredOnUTC() time.Time { return e.Occurred }
func (stockReserved) EventTypeName() string      { return "OrderStockReservedIntegrationEvent" }

type userRegistered struct {
	ID       uuid.UUID `json:"id"`
	Occurred time.Time `json:"occurredOnUtc"`
}

func (e userRegistered) EventID() uuid.UUID       { return e.ID }
func (e userRegistered) OccurredOnUTC() time.Time { return e.Occurred }
func (userRegistered) EventTypeName() string      { return "UserRegisteredIntegrationEvent" }

type noSubscribers struct{ userRegistered }

func (noSubscribers) EventTypeName() string { return "NoSubscribersIntegrationEvent" }

func newEvent() stockReserved {
	return stockReserved{ID: uuid.New(), Occurred: time.Now().UTC(), OrderID: uuid.New()}
}

func fastOptions() eventbus.Options {
	return eventbus.Options{ChannelCapacity: 32, MaxDeliveryAttempts: 3, InitialRetryDelayMs: 2}
}

func TestBuildTopicNameMatchesCanonicalConvention(t *testing.T) {
	cases := map[string]string{
		"UserRegisteredIntegrationEvent":     "user-registered",
		"UserProfileUpdatedIntegrationEvent": "user-profile-updated",
		"ProductPublishedIntegrationEvent":   "product-published",
		"OrderStockReservedIntegrationEvent": "order-stock-reserved",
		"OrderStockRejectedIntegrationEvent": "order-stock-rejected",
		"ShipmentDispatchedIntegrationEvent": "shipment-dispatched",
	}
	for input, want := range cases {
		if got := eventbus.BuildTopicName(input); got != want {
			t.Errorf("BuildTopicName(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestInMemoryBusIsolatesAFailingSubscriberDeadLettersAndReplays(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	subs := eventbus.NewSubscriptions()
	var healthy, flaky atomic.Int32
	var failing atomic.Bool
	failing.Store(true)

	eventbus.Subscribe(subs, "orders.order-stock-reserved", "OrdersHandler", func(context.Context, stockReserved) error {
		healthy.Add(1)
		return nil
	})
	eventbus.Subscribe(subs, "shipments.order-stock-reserved", "ShipmentsHandler", func(context.Context, stockReserved) error {
		flaky.Add(1)
		if failing.Load() {
			return errors.New("simulated transient database timeout")
		}
		return nil
	})
	eventbus.Subscribe(subs, "orders.user-registered", "UnrelatedHandler", func(context.Context, userRegistered) error {
		t.Error("an unrelated topic's subscriber must never run")
		return nil
	})

	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)

	if err := bus.Publish(ctx, newEvent()); err == nil {
		t.Fatal("publishing before Start must fail")
	}
	bus.Start(ctx)

	evt := newEvent()
	if err := bus.Publish(ctx, evt); err == nil {
		t.Fatal("publish must report the subscriber that dead-lettered the event")
	}
	if err := bus.Publish(ctx, noSubscribers{}); err != nil {
		t.Fatalf("publishing to a topic with no subscribers must succeed: %v", err)
	}
	if !diagnostics.WaitForIdle(ctx, 3*time.Second) {
		t.Fatal("timed out waiting for idle")
	}

	if healthy.Load() != 1 || flaky.Load() != 3 {
		t.Fatalf("expected the healthy subscriber once and the flaky one 3 times, got %d and %d", healthy.Load(), flaky.Load())
	}

	snap := diagnostics.Snapshot(ctx)
	if snap.Transport != "in-memory" || snap.TotalPublished != 2 || snap.TotalDelivered != 1 || snap.TotalRetried != 2 || snap.TotalDeadLettered != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if len(snap.Subscriptions) != 3 || snap.Subscriptions[0].TopicName != "order-stock-reserved" {
		t.Fatalf("expected 3 subscriptions sorted by topic, got %+v", snap.Subscriptions)
	}

	// Publishing the same event again and failing again keeps one dead letter with a stable id.
	first := diagnostics.DeadLetters()
	_ = bus.Publish(ctx, evt)
	again := diagnostics.DeadLetters()
	if len(first) != 1 || len(again) != 1 || first[0].ID != again[0].ID || again[0].SubscriptionName != "shipments.order-stock-reserved" {
		t.Fatalf("expected one stable dead letter, got %+v then %+v", first, again)
	}

	if diagnostics.ReplayDeadLetter(ctx, uuid.New()) {
		t.Fatal("replaying an unknown id must report false")
	}
	failing.Store(false)
	if !diagnostics.ReplayDeadLetter(ctx, again[0].ID) {
		t.Fatal("expected the replay to find the dead letter")
	}
	if len(diagnostics.DeadLetters()) != 0 {
		t.Fatal("a successful replay must clear the dead letter")
	}
	if healthy.Load() != 2 {
		t.Fatalf("replay must only rerun the failed subscription, healthy ran %d times", healthy.Load())
	}
}

func TestSubscriptionsRejectDuplicatesEmptyNamesAndLateRegistration(t *testing.T) {
	expectPanic := func(name string, fn func()) {
		t.Helper()
		defer func() {
			if recover() == nil {
				t.Errorf("%s: expected a panic", name)
			}
		}()
		fn()
	}
	noop := func(context.Context, stockReserved) error { return nil }

	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, "orders.order-stock-reserved", "H", noop)
	expectPanic("duplicate", func() { eventbus.Subscribe(subs, "ORDERS.order-stock-reserved", "H", noop) })
	expectPanic("empty name", func() { eventbus.Subscribe(subs, " ", "H", noop) })
	_ = subs.All()
	expectPanic("after freeze", func() { eventbus.Subscribe(subs, "late", "H", noop) })
	if subs.ByName("orders.order-stock-reserved") == nil || subs.ByName("missing") != nil {
		t.Fatal("ByName must find registered subscriptions only")
	}
}

func TestSubscriptionDecodesBrokerBodiesIntoTheEventType(t *testing.T) {
	subs := eventbus.NewSubscriptions()
	var got stockReserved
	eventbus.Subscribe(subs, "orders.order-stock-reserved", "H", func(_ context.Context, evt stockReserved) error {
		got = evt
		return nil
	})
	sub := subs.ByName("orders.order-stock-reserved")
	evt, err := sub.Decode([]byte(`{"id":"6f1c3f1e-0b7c-4a59-9b55-1f5d2f9b4c10","occurredOnUtc":"2026-12-06T10:00:00Z","orderId":"0b0a8f6c-7f46-4a37-8e1d-2d8f5ef7e8a1"}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := sub.Handle(context.Background(), evt); err != nil || got.OrderID.String() != "0b0a8f6c-7f46-4a37-8e1d-2d8f5ef7e8a1" {
		t.Fatalf("decoded event did not reach the handler: %+v (%v)", got, err)
	}
	if _, err := sub.Decode([]byte(`not json`)); err == nil {
		t.Fatal("expected a decode error")
	}
	if err := sub.Handle(context.Background(), userRegistered{}); err == nil {
		t.Fatal("expected a type mismatch error")
	}
}

func TestCancellationStopsRetriesAndWaiting(t *testing.T) {
	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, "orders.order-stock-reserved", "H", func(context.Context, stockReserved) error {
		return errors.New("always fails")
	})
	dispatcher := eventbus.NewDispatcher(eventbus.Options{MaxDeliveryAttempts: 5, InitialRetryDelayMs: 1000}, nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)

	ctx, cancel := context.WithCancel(context.Background())
	bus.Start(ctx)
	time.AfterFunc(50*time.Millisecond, cancel)
	if err := bus.Publish(ctx, newEvent()); err == nil {
		t.Fatal("expected cancellation to abort the publish")
	}
	if diagnostics.WaitForIdle(ctx, time.Second) {
		t.Fatal("WaitForIdle must report false on a cancelled context")
	}
}

func TestNewSelectsTheConfiguredTransport(t *testing.T) {
	subs := eventbus.NewSubscriptions()
	dispatcher := eventbus.NewDispatcher(eventbus.Options{}, nil)
	for transport, want := range map[string]string{"InMemory": "in-memory", "RabbitMq": "rabbitmq"} {
		bus, err := eventbus.New(configWithTransport(transport), subs, dispatcher, nil)
		if err != nil || bus.TransportName() != want {
			t.Fatalf("%s: got %v (%v)", transport, bus, err)
		}
	}
	if _, err := eventbus.New(configWithTransport("Kafka"), subs, dispatcher, nil); err == nil {
		t.Fatal("expected an unknown transport to fail")
	}
}

func TestRabbitMQBusWithoutBrokerFailsPublishAndReportsLocalPending(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, "offline.ok", "OkHandler", func(context.Context, stockReserved) error { return nil })
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	// Port 1 refuses connections, so the supervisor keeps retrying in the background.
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: "amqp://guest:guest@127.0.0.1:1/", Exchange: "offline-events"}, subs, dispatcher, nil)
	bus.Start(ctx)
	bus.Start(ctx) // idempotent

	if err := bus.Publish(ctx, nil); err == nil {
		t.Fatal("expected a nil event to be rejected")
	}
	publishCtx, publishCancel := context.WithTimeout(ctx, 300*time.Millisecond)
	defer publishCancel()
	if err := bus.Publish(publishCtx, newEvent()); err == nil {
		t.Fatal("expected publish to fail while RabbitMQ is unreachable")
	}
	if pending := bus.PendingCount(ctx, "offline.ok"); pending != 0 {
		t.Fatalf("pending = %d, want 0 without a broker", pending)
	}
	if pending := bus.PendingCount(ctx, "unknown"); pending != 0 {
		t.Fatalf("pending for an unknown subscription = %d, want 0", pending)
	}
}

// RabbitMQ round trip: needs a broker, e.g. APP_TEST_RABBITMQ_URL=amqp://guest:guest@localhost:5672/.
func TestRabbitMQBusDeliversAndDeadLetters(t *testing.T) {
	url := os.Getenv("APP_TEST_RABBITMQ_URL")
	if url == "" {
		t.Skip("APP_TEST_RABBITMQ_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	prefix := "go-test-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	subs := eventbus.NewSubscriptions()
	delivered := make(chan uuid.UUID, 4)
	eventbus.Subscribe(subs, prefix+".ok", "OkHandler", func(_ context.Context, evt stockReserved) error {
		delivered <- evt.ID
		return nil
	})
	eventbus.Subscribe(subs, prefix+".fails", "FailingHandler", func(context.Context, stockReserved) error {
		return errors.New("always fails")
	})

	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: url, Exchange: prefix + "-events"}, subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	bus.Start(ctx)

	evt := newEvent()
	deadline := time.Now().Add(15 * time.Second)
	for {
		err := bus.Publish(ctx, evt)
		if err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("publish never succeeded: %v", err)
		}
		time.Sleep(200 * time.Millisecond)
	}

	select {
	case id := <-delivered:
		if id != evt.ID {
			t.Fatalf("delivered the wrong event: %s", id)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the healthy subscription never received the event")
	}
	if !diagnostics.WaitForIdle(ctx, 10*time.Second) {
		t.Fatal("timed out waiting for idle")
	}
	snap := diagnostics.Snapshot(ctx)
	if snap.Transport != "rabbitmq" || snap.TotalDelivered != 1 || snap.TotalDeadLettered != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if dl := diagnostics.DeadLetters(); len(dl) != 1 || dl[0].SubscriptionName != prefix+".fails" {
		t.Fatalf("expected one dead letter for the failing subscription, got %+v", dl)
	}

	// A body that is not the event's JSON never reaches a handler: the broker dead-letters it.
	conn, err := amqp.Dial(url)
	if err != nil {
		t.Fatalf("dial broker: %v", err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		t.Fatalf("open channel: %v", err)
	}
	defer cleanupRabbitTopology(ch, prefix, []string{prefix + ".ok", prefix + ".fails"})
	if err := ch.PublishWithContext(ctx, prefix+"-events", "order-stock-reserved", false, false,
		amqp.Publishing{ContentType: "application/json", Body: []byte("{not json")}); err != nil {
		t.Fatalf("publish raw message: %v", err)
	}
	waitForQueueDepth(t, ch, prefix+".ok.dead-letter", 1)
	if len(delivered) != 0 {
		t.Fatal("the unreadable message reached the handler")
	}
	if err := bus.Publish(ctx, nil); err == nil {
		t.Fatal("expected a nil event to be rejected")
	}
	// An unknown queue reports only what this process holds.
	if pending := bus.PendingCount(ctx, prefix+".missing"); pending != 0 {
		t.Fatalf("expected no pending messages for an unknown queue, got %d", pending)
	}
}

// The broker refuses a topology that clashes with an existing exchange; the bus keeps retrying and
// connects as soon as the clash is gone.
func TestRabbitMQBusRetriesUntilTheTopologyCanBeDeclared(t *testing.T) {
	url := os.Getenv("APP_TEST_RABBITMQ_URL")
	if url == "" {
		t.Skip("APP_TEST_RABBITMQ_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	prefix := "go-test-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	conn, err := amqp.Dial(url)
	if err != nil {
		t.Fatalf("dial broker: %v", err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		t.Fatalf("open channel: %v", err)
	}
	defer cleanupRabbitTopology(ch, prefix, []string{prefix + ".ok"})
	if err := ch.ExchangeDeclare(prefix+"-events", amqp.ExchangeFanout, false, true, false, false, nil); err != nil {
		t.Fatalf("declare clashing exchange: %v", err)
	}

	subs := eventbus.NewSubscriptions()
	delivered := make(chan uuid.UUID, 1)
	eventbus.Subscribe(subs, prefix+".ok", "OkHandler", func(_ context.Context, evt stockReserved) error {
		delivered <- evt.ID
		return nil
	})
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: url, Exchange: prefix + "-events"}, subs, dispatcher, nil)
	bus.Start(ctx)
	time.Sleep(300 * time.Millisecond)
	if err := ch.ExchangeDelete(prefix+"-events", false, false); err != nil {
		t.Fatalf("delete clashing exchange: %v", err)
	}

	evt := newEvent()
	if err := bus.Publish(ctx, evt); err != nil {
		t.Fatalf("publish after the clash was removed: %v", err)
	}
	select {
	case id := <-delivered:
		if id != evt.ID {
			t.Fatalf("delivered the wrong event: %s", id)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the event was never delivered")
	}
}

func waitForQueueDepth(t *testing.T, ch *amqp.Channel, queue string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		q, err := ch.QueueDeclarePassive(queue, true, false, false, false, nil)
		if err == nil && q.Messages >= want {
			return
		}
		if err != nil || time.Now().After(deadline) {
			t.Fatalf("queue %s never reached %d messages (err=%v)", queue, want, err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func cleanupRabbitTopology(ch *amqp.Channel, prefix string, subscriptions []string) {
	for _, name := range subscriptions {
		_, _ = ch.QueueDelete(name, false, false, false)
		_, _ = ch.QueueDelete(name+".dead-letter", false, false, false)
	}
	_ = ch.ExchangeDelete(prefix+"-events", false, false)
	_ = ch.ExchangeDelete(prefix+"-events.dead-letter", false, false)
}

func TestInMemoryBusRejectsNilEventsAndWaitForIdleHonoursItsLimits(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	subs := eventbus.NewSubscriptions()
	release := make(chan struct{})
	eventbus.Subscribe(subs, "slow.consumer", "SlowHandler", func(context.Context, stockReserved) error {
		<-release
		return nil
	})
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	bus.Start(ctx)

	if err := bus.Publish(ctx, nil); err == nil {
		t.Fatal("expected a nil event to be rejected")
	}
	done := make(chan error, 1)
	go func() { done <- bus.Publish(ctx, newEvent()) }()
	time.Sleep(50 * time.Millisecond)
	if diagnostics.WaitForIdle(ctx, 60*time.Millisecond) {
		t.Fatal("a running handler is not idle")
	}
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("publish failed: %v", err)
	}
	cancelled, stop := context.WithCancel(ctx)
	stop()
	if diagnostics.WaitForIdle(cancelled, time.Second) {
		t.Fatal("a cancelled wait never reports idle")
	}
}

// While another consumer holds a subscription queue exclusively the bus cannot start consuming; it closes
// the connection, waits and tries again, and delivers once the queue is free.
func TestRabbitMQBusRetriesWhileASubscriptionQueueIsLocked(t *testing.T) {
	url := os.Getenv("APP_TEST_RABBITMQ_URL")
	if url == "" {
		t.Skip("APP_TEST_RABBITMQ_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	prefix := "go-test-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	queue := prefix + ".ok"
	conn, err := amqp.Dial(url)
	if err != nil {
		t.Fatalf("dial broker: %v", err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		t.Fatalf("open channel: %v", err)
	}
	defer cleanupRabbitTopology(ch, prefix, []string{queue})
	args := amqp.Table{"x-dead-letter-exchange": prefix + "-events.dead-letter", "x-dead-letter-routing-key": queue}
	if _, err := ch.QueueDeclare(queue, true, false, false, false, args); err != nil {
		t.Fatalf("declare queue: %v", err)
	}
	if _, err := ch.Consume(queue, "exclusive-holder", false, true, false, false, nil); err != nil {
		t.Fatalf("exclusive consume: %v", err)
	}

	subs := eventbus.NewSubscriptions()
	delivered := make(chan uuid.UUID, 1)
	eventbus.Subscribe(subs, queue, "OkHandler", func(_ context.Context, evt stockReserved) error {
		delivered <- evt.ID
		return nil
	})
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: url, Exchange: prefix + "-events"}, subs, dispatcher, nil)
	bus.Start(ctx)
	time.Sleep(500 * time.Millisecond)
	if err := ch.Cancel("exclusive-holder", false); err != nil {
		t.Fatalf("release the queue: %v", err)
	}

	evt := newEvent()
	deadline := time.Now().Add(15 * time.Second)
	for {
		if err := bus.Publish(ctx, evt); err == nil {
			break
		} else if time.Now().After(deadline) {
			t.Fatalf("publish never succeeded: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	select {
	case id := <-delivered:
		if id != evt.ID {
			t.Fatalf("delivered the wrong event: %s", id)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the event was never delivered after the queue was released")
	}
}

// concurrencyGate holds every delivery in its handler until the test releases that event, and opens
// allArrived once n deliveries are in their handlers at the same time.
type concurrencyGate struct {
	n          int32
	arrived    atomic.Int32
	allArrived chan struct{}
	release    map[uuid.UUID]chan struct{}
	poison     uuid.UUID
}

func newConcurrencyGate(events []stockReserved, poison uuid.UUID) *concurrencyGate {
	g := &concurrencyGate{n: int32(len(events)), allArrived: make(chan struct{}), release: make(map[uuid.UUID]chan struct{}), poison: poison}
	for _, evt := range events {
		g.release[evt.ID] = make(chan struct{})
	}
	return g
}

func (g *concurrencyGate) handle(_ context.Context, evt stockReserved) error {
	if g.arrived.Add(1) == g.n {
		close(g.allArrived)
	}
	select {
	case <-g.release[evt.ID]:
	case <-time.After(20 * time.Second):
		return errors.New("the test never released this delivery")
	}
	if evt.ID == g.poison {
		return errors.New("always fails")
	}
	return nil
}

func (g *concurrencyGate) waitForAll(t *testing.T) {
	t.Helper()
	select {
	case <-g.allArrived:
	case <-time.After(10 * time.Second):
		t.Fatalf("expected %d deliveries in their handlers at the same time, got %d", g.n, g.arrived.Load())
	}
}

func TestInMemoryBusHandlesOneSubscriptionConcurrentlyAndEachPublishWaitsForItsOwnDelivery(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	const n = 4
	events := make([]stockReserved, n)
	for i := range events {
		events[i] = newEvent()
	}
	poison := events[n-1]
	gate := newConcurrencyGate(events, poison.ID)

	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, "orders.order-stock-reserved", "OrdersHandler", gate.handle)
	opts := fastOptions()
	opts.ConsumerConcurrency = n
	dispatcher := eventbus.NewDispatcher(opts, nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	bus.Start(ctx)

	results := make([]chan error, n)
	for i, evt := range events {
		results[i] = make(chan error, 1)
		go func() { results[i] <- bus.Publish(ctx, evt) }()
	}
	gate.waitForAll(t)

	result := func(i int) error {
		t.Helper()
		select {
		case err := <-results[i]:
			return err
		case <-time.After(10 * time.Second):
			t.Fatalf("publish %d never completed", i)
			return nil
		}
	}
	expectPending := func(indexes ...int) {
		t.Helper()
		for _, i := range indexes {
			if len(results[i]) != 0 {
				t.Fatalf("publish %d completed before its own delivery was handled", i)
			}
		}
	}

	// All four deliveries are in their handlers and no publish has returned.
	expectPending(0, 1, 2, 3)
	if snap := diagnostics.Snapshot(ctx); snap.ActiveInFlight != n || snap.Subscriptions[0].PendingMessages != 0 {
		t.Fatalf("expected %d deliveries in flight and none queued, got %+v", n, snap)
	}

	close(gate.release[events[0].ID])
	if err := result(0); err != nil {
		t.Fatalf("publish 0 failed: %v", err)
	}
	expectPending(1, 2, 3)

	// The dead-lettered delivery fails its own publish only.
	close(gate.release[poison.ID])
	if err := result(n - 1); err == nil {
		t.Fatal("the publish of the dead-lettered event must fail")
	}
	expectPending(1, 2)

	close(gate.release[events[1].ID])
	close(gate.release[events[2].ID])
	if err := errors.Join(result(1), result(2)); err != nil {
		t.Fatalf("the other publishes must succeed: %v", err)
	}

	if !diagnostics.WaitForIdle(ctx, 3*time.Second) {
		t.Fatal("timed out waiting for idle")
	}
	snap := diagnostics.Snapshot(ctx)
	if snap.TotalPublished != n || snap.TotalDelivered != n-1 || snap.TotalRetried != 2 || snap.TotalDeadLettered != 1 || snap.ActiveInFlight != 0 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if dl := diagnostics.DeadLetters(); len(dl) != 1 || dl[0].EventID != poison.ID || dl[0].Attempts != 3 {
		t.Fatalf("expected one dead letter for the failing event, got %+v", dl)
	}
}

// One queue with prefetch 4: four deliveries are handled at the same time, published by four
// concurrent publishers, and each one is acked or dead-lettered on its own.
func TestRabbitMQBusHandlesOneSubscriptionConcurrently(t *testing.T) {
	url := os.Getenv("APP_TEST_RABBITMQ_URL")
	if url == "" {
		t.Skip("APP_TEST_RABBITMQ_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	const n = 4
	events := make([]stockReserved, n)
	for i := range events {
		events[i] = newEvent()
	}
	poison := events[n-1]
	gate := newConcurrencyGate(events, poison.ID)

	prefix := "go-test-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	queue := prefix + ".concurrent"
	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, queue, "ConcurrentHandler", gate.handle)
	opts := fastOptions()
	opts.ConsumerConcurrency = n
	dispatcher := eventbus.NewDispatcher(opts, nil)
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: url, Exchange: prefix + "-events"}, subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	bus.Start(ctx)

	conn, err := amqp.Dial(url)
	if err != nil {
		t.Fatalf("dial broker: %v", err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		t.Fatalf("open channel: %v", err)
	}
	defer cleanupRabbitTopology(ch, prefix, []string{queue})

	published := make(chan error, n)
	for _, evt := range events {
		go func() { published <- bus.Publish(ctx, evt) }()
	}
	for range events {
		select {
		case err := <-published:
			if err != nil {
				t.Fatalf("concurrent publish failed: %v", err)
			}
		case <-time.After(15 * time.Second):
			t.Fatal("a concurrent publish never got its confirm")
		}
	}
	gate.waitForAll(t)
	if pending := bus.PendingCount(ctx, queue); pending != n {
		t.Fatalf("expected %d unacked deliveries, got %d", n, pending)
	}

	// Acking one delivery leaves the three others unacked.
	close(gate.release[events[0].ID])
	waitForPending(t, bus, queue, n-1)
	for _, evt := range events[1:] {
		close(gate.release[evt.ID])
	}
	if !diagnostics.WaitForIdle(ctx, 10*time.Second) {
		t.Fatal("timed out waiting for idle")
	}
	snap := diagnostics.Snapshot(ctx)
	if snap.TotalDelivered != n-1 || snap.TotalDeadLettered != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	waitForQueueDepth(t, ch, queue+".dead-letter", 1)
	if dl := diagnostics.DeadLetters(); len(dl) != 1 || dl[0].EventID != poison.ID {
		t.Fatalf("expected one dead letter for the failing event, got %+v", dl)
	}
}

func waitForPending(t *testing.T, bus *eventbus.RabbitMQBus, queue string, want int) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for bus.PendingCount(context.Background(), queue) != want {
		if time.Now().After(deadline) {
			t.Fatalf("queue %s never reached %d pending messages", queue, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A delivery that is still in its handler when the process stops is not a failed delivery: it goes
// back to its queue, not to the dead-letter queue.
func TestRabbitMQBusLeavesInFlightDeliveriesInTheQueueOnShutdown(t *testing.T) {
	url := os.Getenv("APP_TEST_RABBITMQ_URL")
	if url == "" {
		t.Skip("APP_TEST_RABBITMQ_URL not set")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	prefix := "go-test-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	queue := prefix + ".shutdown"
	subs := eventbus.NewSubscriptions()
	entered := make(chan struct{})
	eventbus.Subscribe(subs, queue, "BlockedHandler", func(ctx context.Context, _ stockReserved) error {
		close(entered)
		<-ctx.Done()
		return ctx.Err()
	})
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewRabbitMQBus(eventbus.RabbitMQOptions{URL: url, Exchange: prefix + "-events"}, subs, dispatcher, nil)
	bus.Start(ctx)

	conn, err := amqp.Dial(url)
	if err != nil {
		t.Fatalf("dial broker: %v", err)
	}
	defer conn.Close()
	ch, err := conn.Channel()
	if err != nil {
		t.Fatalf("open channel: %v", err)
	}
	defer cleanupRabbitTopology(ch, prefix, []string{queue})

	if err := bus.Publish(ctx, newEvent()); err != nil {
		t.Fatalf("publish failed: %v", err)
	}
	select {
	case <-entered:
	case <-time.After(10 * time.Second):
		t.Fatal("the event was never delivered")
	}
	cancel()

	waitForQueueDepth(t, ch, queue, 1)
	if q, err := ch.QueueDeclarePassive(queue+".dead-letter", true, false, false, false, nil); err != nil || q.Messages != 0 {
		t.Fatalf("expected an empty dead-letter queue, got %d messages (err=%v)", q.Messages, err)
	}
}

func TestAPanickingHandlerIsRetriedAndDeadLetteredInsteadOfCrashing(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	subs := eventbus.NewSubscriptions()
	var calls atomic.Int32
	eventbus.Subscribe(subs, "shipments.order-stock-reserved", "PanickingHandler", func(context.Context, stockReserved) error {
		calls.Add(1)
		panic("handler bug")
	})
	dispatcher := eventbus.NewDispatcher(fastOptions(), nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	diagnostics := eventbus.NewDiagnostics(bus, subs, dispatcher)
	bus.Start(ctx)

	if err := bus.Publish(ctx, newEvent()); err == nil {
		t.Fatal("a panicking subscriber must fail the publish")
	}
	dl := diagnostics.DeadLetters()
	if calls.Load() != 3 || len(dl) != 1 || !strings.Contains(dl[0].ErrorMessage, "panicked: handler bug") {
		t.Fatalf("expected 3 attempts and one dead letter naming the panic, got %d and %+v", calls.Load(), dl)
	}
}
