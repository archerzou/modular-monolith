package common_test

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/inbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
)

type testDomainEvt struct {
	domain.BaseDomainEvent
	Payload string `json:"payload"`
}

type testIntegrationEvt struct {
	ID        uuid.UUID `json:"id"`
	Occurred  time.Time `json:"occurredOnUtc"`
	EventType string    `json:"-"`
}

func (e testIntegrationEvt) EventID() uuid.UUID       { return e.ID }
func (e testIntegrationEvt) OccurredOnUTC() time.Time { return e.Occurred }
func (e testIntegrationEvt) EventTypeName() string    { return e.EventType }

func TestDatabaseHelpersOutboxAndInboxIntegration(t *testing.T) {
	dbURL := os.Getenv("APP_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}

	ctx := context.Background()

	// Bad URL error path
	if _, err := common.NewPgPool(ctx, "://invalid-url"); err == nil {
		t.Fatal("expected error for invalid database URL")
	}
	// Unreachable host error path
	shortCtx, cancelShort := context.WithTimeout(ctx, 200*time.Millisecond)
	defer cancelShort()
	if _, err := common.NewPgPool(shortCtx, "postgres://modular_monolith:bad@127.0.0.1:1/modular_monolith?sslmode=disable"); err == nil {
		t.Fatal("expected error pinging unreachable postgres")
	}

	pool, err := common.NewPgPool(ctx, dbURL)
	if err != nil {
		t.Fatalf("NewPgPool failed: %v", err)
	}
	defer pool.Close()

	// VerifyZeroPublicSchemaTables passes on clean database
	if err := common.VerifyZeroPublicSchemaTables(ctx, pool); err != nil {
		t.Fatalf("VerifyZeroPublicSchemaTables failed on clean db: %v", err)
	}

	// CheckSchemaReady on missing schema returns error
	if err := common.CheckSchemaReady(ctx, pool, "nonexistent_schema_xyz"); err == nil {
		t.Fatal("expected error for missing schema")
	}

	// Create temporary isolated test schema for outbox/inbox/tx tests, cleaned up on exit
	const schema = "modular_monolith_infra_test"
	defer func() {
		_, _ = pool.Exec(context.Background(), "DROP SCHEMA IF EXISTS modular_monolith_infra_test CASCADE")
	}()

	_, err = pool.Exec(ctx, `
		CREATE SCHEMA IF NOT EXISTS modular_monolith_infra_test;
		CREATE TABLE IF NOT EXISTS modular_monolith_infra_test.outbox_messages (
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
		CREATE TABLE IF NOT EXISTS modular_monolith_infra_test.outbox_message_consumers (
			outbox_message_id uuid NOT NULL,
			name varchar(500) NOT NULL,
			PRIMARY KEY (outbox_message_id, name)
		);
		CREATE TABLE IF NOT EXISTS modular_monolith_infra_test.inbox_messages (
			id uuid PRIMARY KEY,
			type varchar(300) NOT NULL,
			content jsonb NOT NULL,
			occurred_on_utc timestamptz NOT NULL,
			processed_on_utc timestamptz NOT NULL
		);
		CREATE TABLE IF NOT EXISTS modular_monolith_infra_test.inbox_message_consumers (
			inbox_message_id uuid NOT NULL,
			name varchar(500) NOT NULL,
			PRIMARY KEY (inbox_message_id, name)
		);
	`)
	if err != nil {
		t.Fatalf("setup infra test schema failed: %v", err)
	}

	if err := common.CheckSchemaReady(ctx, pool, schema); err != nil {
		t.Fatalf("CheckSchemaReady(%s) failed: %v", schema, err)
	}

	// ExecuteWithNewTx + RunInTx (nested ambient + standalone + error rollback + postCommit)
	var postCommitFired bool
	err = common.ExecuteWithNewTx(ctx, pool, func(txCtx context.Context, _ pgx.Tx) error {
		return common.RunInTx(txCtx, pool, func(innerCtx context.Context, tx pgx.Tx, afterCommit func(func())) error {
			// Empty events slice is no-op
			if err := outbox.InsertEvents(innerCtx, tx, schema, nil); err != nil {
				return err
			}
			evt := testDomainEvt{
				BaseDomainEvent: domain.NewBaseDomainEvent("TestEvt"),
				Payload:         "hello",
			}
			tpCtx := common.WithTraceParent(innerCtx, "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
			if err := outbox.InsertEvents(tpCtx, tx, schema, []domain.DomainEvent{evt}); err != nil {
				return err
			}
			afterCommit(func() { postCommitFired = true })
			return nil
		})
	})
	if err != nil || !postCommitFired {
		t.Fatalf("ExecuteWithNewTx failed: err=%v postCommit=%v", err, postCommitFired)
	}

	// Standalone RunInTx + error rollback
	if err := common.RunInTx(ctx, pool, func(_ context.Context, _ pgx.Tx, _ func(func())) error {
		return errors.New("intentional rollback")
	}); err == nil {
		t.Fatal("expected RunInTx to return error")
	}
	var standaloneHook bool
	if err := common.RunInTx(ctx, pool, func(_ context.Context, _ pgx.Tx, afterCommit func(func())) error {
		afterCommit(func() { standaloneHook = true })
		return nil
	}); err != nil || !standaloneHook {
		t.Fatalf("standalone RunInTx failed: err=%v hook=%v", err, standaloneHook)
	}

	// Processor: H1 succeeds, H2 fails once with an over-long error. With no retry delay the same
	// pass claims the row again, skips H1 (already recorded) and runs H2 a second time.
	var h1Calls, h2Calls int
	tracer := common.NewTelemetry(common.Config{OtelServiceName: "Test"})
	proc := outbox.NewProcessor("InfraTest", schema, pool, outbox.NewSignal(), map[string][]outbox.Handler{
		"TestEvt": {
			{Name: "H1", Dispatch: func(_ context.Context, _ []byte) error {
				h1Calls++
				return nil
			}},
			{Name: "H2", Dispatch: func(_ context.Context, _ []byte) error {
				h2Calls++
				if h2Calls == 1 {
					return errors.New(strings.Repeat("E", 2100))
				}
				return nil
			}},
		},
	}, tracer, outbox.Options{MaxAttempts: 3})
	if proc.IsBusy() {
		t.Fatal("expected processor not busy initially")
	}
	if err := proc.ProcessPending(ctx); err != nil {
		t.Fatalf("ProcessPending failed: %v", err)
	}
	if h1Calls != 1 || h2Calls != 2 {
		t.Fatalf("expected H1=1 (idempotent skip on retry) and H2=2, got H1=%d H2=%d", h1Calls, h2Calls)
	}
	var attempts int
	var processed bool
	if err := pool.QueryRow(ctx, `SELECT attempt_count, processed_on_utc IS NOT NULL FROM modular_monolith_infra_test.outbox_messages`).Scan(&attempts, &processed); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || !processed {
		t.Fatalf("expected one failed attempt then success, got attempts=%d processed=%v", attempts, processed)
	}

	// A message that always fails is retried MaxAttempts times, then stays parked.
	if _, err := pool.Exec(ctx, `INSERT INTO modular_monolith_infra_test.outbox_messages (id, type, content, occurred_on_utc) VALUES ($1, 'TestEvt.v1', '{}', now())`, uuid.New()); err != nil {
		t.Fatal(err)
	}
	var poisonCalls int
	poison := outbox.NewProcessor("InfraTest", schema, pool, outbox.NewSignal(), map[string][]outbox.Handler{
		"TestEvt": {{Name: "Poison", Dispatch: func(_ context.Context, _ []byte) error {
			poisonCalls++
			return errors.New("always fails")
		}}},
	}, tracer, outbox.Options{MaxAttempts: 3})
	for range 2 {
		if err := poison.ProcessPending(ctx); err != nil {
			t.Fatal(err)
		}
	}
	if poisonCalls != 3 {
		t.Fatalf("expected exactly MaxAttempts=3 calls, got %d", poisonCalls)
	}

	// Inbox: a failing first delivery rolls back its claim, so the retry runs; duplicates are skipped.
	ie := testIntegrationEvt{ID: uuid.New(), Occurred: time.Now().UTC(), EventType: "SampleIntegrationEvent"}
	if err := inbox.Handle(ctx, pool, schema, "consumer.one", ie, func(_ context.Context, _ pgx.Tx) error {
		return errors.New("transient work error")
	}); err == nil {
		t.Fatal("expected inbox work error")
	}

	var workRuns int
	var inboxHook bool
	for i := 0; i < 2; i++ {
		err := inbox.Handle(ctx, pool, schema, "consumer.one", ie, func(txCtx context.Context, _ pgx.Tx) error {
			workRuns++
			_, addHook, ok := common.AmbientTx(txCtx)
			if !ok {
				return errors.New("expected ambient tx in inbox work")
			}
			addHook(func() { inboxHook = true })
			return nil
		})
		if err != nil {
			t.Fatalf("inbox.Handle run %d failed: %v", i, err)
		}
	}
	if workRuns != 1 || !inboxHook {
		t.Fatalf("expected inbox work to execute exactly once with postCommit hook, got runs=%d hook=%v", workRuns, inboxHook)
	}
	var recordedType string
	if err := pool.QueryRow(ctx, `SELECT type FROM modular_monolith_infra_test.inbox_messages WHERE id = $1`, ie.ID).Scan(&recordedType); err != nil || recordedType != "sample" {
		t.Fatalf("expected the inbox to record the topic name, got %q (%v)", recordedType, err)
	}
}

func TestApplyModuleSchemaReportsFailures(t *testing.T) {
	dbURL := os.Getenv("APP_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := common.NewPgPool(ctx, dbURL)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()

	if err := common.ApplyModuleSchema(ctx, pool, "SELECT 1"); err != nil {
		t.Fatalf("a valid schema script must apply: %v", err)
	}
	if err := common.ApplyModuleSchema(ctx, pool, "SELECT 1/0"); err == nil {
		t.Fatal("a failing schema script must report its error")
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if err := common.ApplyModuleSchema(cancelled, pool, "SELECT 1"); err == nil {
		t.Fatal("a cancelled context must fail")
	}
}
