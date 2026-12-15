package common_test

import (
	"context"
	"os"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
)

type numberedEvt struct {
	N int `json:"n"`
}

type numberedIntegrationEvt struct {
	ID uuid.UUID
	N  int
}

func (e numberedIntegrationEvt) EventID() uuid.UUID     { return e.ID }
func (numberedIntegrationEvt) OccurredOnUTC() time.Time { return time.Time{} }
func (numberedIntegrationEvt) EventTypeName() string    { return "NumberedIntegrationEvent" }

// newOutboxSchema creates a schema that holds only the outbox tables and count numbered messages in
// outbox order. Each test uses its own schema because Go runs the packages' tests side by side.
func newOutboxSchema(t *testing.T, schema string, count int) *pgxpool.Pool {
	t.Helper()
	dbURL := os.Getenv("APP_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := common.NewPgPool(ctx, dbURL)
	if err != nil {
		t.Fatalf("NewPgPool failed: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), "DROP SCHEMA IF EXISTS "+schema+" CASCADE")
		pool.Close()
	})
	_, err = pool.Exec(ctx, `
		DROP SCHEMA IF EXISTS `+schema+` CASCADE;
		CREATE SCHEMA `+schema+`;
		CREATE TABLE `+schema+`.outbox_messages (
			id uuid PRIMARY KEY,
			type varchar(300) NOT NULL,
			content jsonb NOT NULL,
			trace_parent varchar(128) NULL,
			occurred_on_utc timestamptz NOT NULL,
			processed_on_utc timestamptz NULL,
			error varchar(2000) NULL,
			attempt_count integer NOT NULL DEFAULT 0,
			next_attempt_on_utc timestamptz NULL
		);
		CREATE TABLE `+schema+`.outbox_message_consumers (
			outbox_message_id uuid NOT NULL,
			name varchar(500) NOT NULL,
			PRIMARY KEY (outbox_message_id, name)
		)`)
	if err != nil {
		t.Fatalf("setup of %s failed: %v", schema, err)
	}
	_, err = pool.Exec(ctx, `
		INSERT INTO `+schema+`.outbox_messages (id, type, content, occurred_on_utc)
		SELECT gen_random_uuid(), 'Numbered.v1', jsonb_build_object('n', n), now() - make_interval(secs => $1::int - n)
		FROM generate_series(0, $1::int - 1) AS n`, count)
	if err != nil {
		t.Fatalf("filling the outbox of %s failed: %v", schema, err)
	}
	return pool
}

func waitForEmptyOutbox(t *testing.T, pool *pgxpool.Pool, schema string) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		var pending int
		if err := pool.QueryRow(context.Background(),
			`SELECT count(*) FROM `+schema+`.outbox_messages WHERE processed_on_utc IS NULL`).Scan(&pending); err != nil {
			t.Fatal(err)
		}
		if pending == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%d outbox messages were never processed", pending)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestOutboxWorkersDispatchEveryMessageExactlyOnceAndInParallel(t *testing.T) {
	const schema, total = "modular_monolith_outbox_workers_test", 200
	pool := newOutboxSchema(t, schema, total)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	calls := make(map[int]int)
	var arrived atomic.Int32
	var overlapped atomic.Bool
	second := make(chan struct{})
	tracer := common.NewTelemetry(common.Config{OtelServiceName: "Test"})
	proc := outbox.NewProcessor("WorkersTest", schema, pool, outbox.NewSignal(), map[string][]outbox.Handler{
		"Numbered": {outbox.On("Count", func(_ context.Context, evt numberedEvt) error {
			// The first message stays in its handler until a second one, claimed by another worker,
			// is in its handler too. One worker alone would run into the timeout.
			switch arrived.Add(1) {
			case 1:
				select {
				case <-second:
					overlapped.Store(true)
				case <-time.After(10 * time.Second):
				}
			case 2:
				close(second)
			}
			mu.Lock()
			calls[evt.N]++
			mu.Unlock()
			return nil
		})},
	}, tracer, outbox.Options{MaxAttempts: 3, Workers: 4})
	proc.Start(ctx)
	waitForEmptyOutbox(t, pool, schema)

	if !overlapped.Load() {
		t.Fatal("expected at least two messages to be dispatched at the same time")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(calls) != total {
		t.Fatalf("expected %d distinct messages, got %d", total, len(calls))
	}
	for n, count := range calls {
		if count != 1 {
			t.Fatalf("message %d was dispatched %d times", n, count)
		}
	}
	var consumers, retried int
	if err := pool.QueryRow(ctx, `SELECT
			(SELECT count(*) FROM `+schema+`.outbox_message_consumers),
			(SELECT count(*) FROM `+schema+`.outbox_messages WHERE attempt_count > 0 OR error IS NOT NULL)`).Scan(&consumers, &retried); err != nil {
		t.Fatal(err)
	}
	if consumers != total || retried != 0 {
		t.Fatalf("expected %d recorded handlers and no retries, got %d and %d", total, consumers, retried)
	}
}

func TestOneOutboxWorkerAndOneConsumerHandleInOutboxOrder(t *testing.T) {
	// More than two batches, so the order must also hold from one claim to the next.
	const schema, total = "modular_monolith_outbox_order_test", 60
	pool := newOutboxSchema(t, schema, total)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var mu sync.Mutex
	var handled []int
	subs := eventbus.NewSubscriptions()
	eventbus.Subscribe(subs, "order-test.numbered", "NumberedHandler", func(_ context.Context, evt numberedIntegrationEvt) error {
		mu.Lock()
		handled = append(handled, evt.N)
		mu.Unlock()
		return nil
	})
	dispatcher := eventbus.NewDispatcher(eventbus.Options{ConsumerConcurrency: 1}, nil)
	bus := eventbus.NewInMemoryBus(subs, dispatcher, nil)
	bus.Start(ctx)

	tracer := common.NewTelemetry(common.Config{OtelServiceName: "Test"})
	proc := outbox.NewProcessor("OrderTest", schema, pool, outbox.NewSignal(), map[string][]outbox.Handler{
		"Numbered": {outbox.On("Publish", func(ctx context.Context, evt numberedEvt) error {
			return bus.Publish(ctx, numberedIntegrationEvt{ID: uuid.New(), N: evt.N})
		})},
	}, tracer, outbox.Options{MaxAttempts: 3, Workers: 1})
	proc.Start(ctx)
	waitForEmptyOutbox(t, pool, schema)

	want := make([]int, total)
	for i := range want {
		want[i] = i
	}
	mu.Lock()
	defer mu.Unlock()
	if !slices.Equal(handled, want) {
		t.Fatalf("expected the handling order to be the outbox order, got %v", handled)
	}
}

func TestEffectiveOutboxWorkersStayWithinHalfOfThePool(t *testing.T) {
	cases := []struct{ configured, poolMax, modules, want int }{
		// The default fits the 64-connection pool, which allows 64 / (2 * 5) = 6.
		{4, 64, 5, 4},
		{8, 64, 5, 6},
		{6, 64, 5, 6},
		{100, 200, 5, 20},
		// A small pool leaves one worker per module.
		{4, 20, 5, 2},
		{4, 10, 5, 1},
		{4, 4, 5, 1},
		{4, 0, 5, 1},
		// Below 1 means 1.
		{1, 64, 5, 1},
		{0, 64, 5, 1},
		{-3, 64, 5, 1},
		{4, 64, 1, 4},
		{4, 64, 0, 4},
	}
	for _, c := range cases {
		if got := outbox.EffectiveWorkers(c.configured, c.poolMax, c.modules); got != c.want {
			t.Errorf("EffectiveWorkers(%d, %d, %d) = %d, want %d", c.configured, c.poolMax, c.modules, got, c.want)
		}
	}
}
