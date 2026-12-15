// Package outbox stores domain events in the module's own transaction and dispatches them afterwards.
package outbox

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"runtime/debug"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const (
	batchSize      = 25
	typeVersion    = ".v1"
	maxErrorLength = 1900
)

// Options bound how often a failing message is retried, how long processed messages are kept and how
// many workers dispatch one module's outbox.
type Options struct {
	MaxAttempts int
	RetryDelay  time.Duration
	// RetentionDays deletes processed outbox rows and inbox records older than this; zero or less keeps them.
	RetentionDays int
	// Workers is the number of outbox workers per module; below 1 means 1.
	Workers int
}

// OptionsFrom reads Outbox__MaxAttempts, Outbox__RetryDelaySeconds, Outbox__RetentionDays and Outbox__Workers.
func OptionsFrom(cfg common.Config) Options {
	return Options{
		MaxAttempts:   max(1, cfg.OutboxMaxAttempts),
		RetryDelay:    time.Duration(max(0, cfg.OutboxRetryDelaySeconds)) * time.Second,
		RetentionDays: cfg.OutboxRetentionDays,
		Workers:       cfg.OutboxWorkers,
	}
}

// EffectiveWorkers caps the configured workers per module so that claimed batches never hold more than
// half of the connection pool: a worker keeps its connection for the whole batch while the handlers it
// waits for need connections of their own.
func EffectiveWorkers(configured, poolMax, moduleCount int) int {
	return min(max(1, configured), max(1, poolMax/(2*max(1, moduleCount))))
}

const (
	retentionInterval  = time.Hour
	retentionBatchSize = 1000
)

// Signal is a capacity-1 wakeup channel pulsed right after an outbox transaction commits. Every worker
// of the module waits on it, so one pulse wakes one idle worker; a pulse nobody is waiting for stays
// buffered for the next worker that becomes idle.
type Signal struct {
	ch chan struct{}
}

func NewSignal() *Signal {
	return &Signal{ch: make(chan struct{}, 1)}
}

func (s *Signal) Notify() {
	select {
	case s.ch <- struct{}{}:
	default:
	}
}

// QueueEvents adds the inserts for domain events to a batch the caller sends inside its module transaction,
// so an aggregate and its events travel in one round trip.
func QueueEvents(ctx context.Context, batch *pgx.Batch, schema string, events []domain.DomainEvent) error {
	var traceParent *string
	if tp := common.TraceParentFromContext(ctx); tp != "" {
		traceParent = &tp
	}

	insert := `INSERT INTO ` + common.QualifiedTable(schema, "outbox_messages") + ` (id, type, content, trace_parent, occurred_on_utc)
		VALUES ($1, $2, $3, $4, $5)`
	for _, evt := range events {
		payload, err := json.Marshal(evt)
		if err != nil {
			return fmt.Errorf("marshal domain event %s: %w", evt.EventType(), err)
		}
		batch.Queue(insert, evt.EventID(), evt.EventType()+typeVersion, payload, traceParent, evt.OccurredOnUTC())
	}
	return nil
}

// InsertEvents writes domain events inside the caller's module transaction.
func InsertEvents(ctx context.Context, tx pgx.Tx, schema string, events []domain.DomainEvent) error {
	if len(events) == 0 {
		return nil
	}
	batch := &pgx.Batch{}
	if err := QueueEvents(ctx, batch, schema, events); err != nil {
		return err
	}
	if err := tx.SendBatch(ctx, batch).Close(); err != nil {
		return fmt.Errorf("insert outbox events: %w", err)
	}
	return nil
}

// Handler runs one named handler for a serialized domain event.
type Handler struct {
	Name     string
	Dispatch func(ctx context.Context, rawJSON []byte) error
}

// On wraps a typed domain event handler.
func On[E any](name string, handle func(ctx context.Context, evt E) error) Handler {
	return Handler{
		Name: name,
		Dispatch: func(ctx context.Context, raw []byte) error {
			var evt E
			if err := json.Unmarshal(raw, &evt); err != nil {
				return err
			}
			return handle(ctx, evt)
		},
	}
}

type queries struct {
	claim, consumers, insertConsumer, markProcessed, markFailed, purgeOutbox, purgeInbox string
}

// purgeSQL deletes one batch of expired processed messages and their consumer rows, returning the count.
func purgeSQL(messages, consumers, foreignKey string) string {
	return `WITH expired AS (
			DELETE FROM ` + messages + `
			WHERE id IN (
				SELECT id FROM ` + messages + `
				WHERE processed_on_utc < now() - make_interval(days => $1)
				ORDER BY processed_on_utc
				LIMIT ` + strconv.Itoa(retentionBatchSize) + `)
			RETURNING id
		), consumers AS (
			DELETE FROM ` + consumers + ` WHERE ` + foreignKey + ` IN (SELECT id FROM expired)
		)
		SELECT COUNT(*)::int FROM expired`
}

func queriesFor(schema string) queries {
	messages := common.QualifiedTable(schema, "outbox_messages")
	consumers := common.QualifiedTable(schema, "outbox_message_consumers")
	return queries{
		purgeOutbox: purgeSQL(messages, consumers, "outbox_message_id"),
		purgeInbox: purgeSQL(
			common.QualifiedTable(schema, "inbox_messages"),
			common.QualifiedTable(schema, "inbox_message_consumers"),
			"inbox_message_id"),
		// Several instances can poll together: SKIP LOCKED hands each one a disjoint batch.
		claim: `SELECT id, type, content, trace_parent, attempt_count
			FROM ` + messages + `
			WHERE processed_on_utc IS NULL
			  AND attempt_count < $2
			  AND (next_attempt_on_utc IS NULL OR next_attempt_on_utc <= now())
			ORDER BY occurred_on_utc
			LIMIT $1
			FOR UPDATE SKIP LOCKED`,
		consumers:      `SELECT name FROM ` + consumers + ` WHERE outbox_message_id = $1`,
		insertConsumer: `INSERT INTO ` + consumers + ` (outbox_message_id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
		markProcessed: `UPDATE ` + messages + `
			SET processed_on_utc = now(), error = NULL, next_attempt_on_utc = NULL
			WHERE id = $1`,
		markFailed: `UPDATE ` + messages + `
			SET attempt_count = attempt_count + 1, error = $2, next_attempt_on_utc = now() + $3::interval
			WHERE id = $1`,
	}
}

// Processor dispatches one module's outbox messages to its domain event handlers. Each message is
// retried up to MaxAttempts times, RetryDelay apart; after that it stays in the table as a dead letter.
type Processor struct {
	module   string
	pool     *pgxpool.Pool
	sql      queries
	signal   *Signal
	handlers map[string][]Handler
	tracer   *common.Telemetry
	opts     Options
	workers  int
	busy     atomic.Int64
	running  sync.WaitGroup

	nextPurge time.Time
}

func NewProcessor(module, schema string, pool *pgxpool.Pool, signal *Signal, handlers map[string][]Handler, tracer *common.Telemetry, opts Options) *Processor {
	return &Processor{
		module:   module,
		pool:     pool,
		sql:      queriesFor(schema),
		signal:   signal,
		handlers: handlers,
		tracer:   tracer,
		opts:     opts,
		workers:  max(1, opts.Workers),
	}
}

func (p *Processor) IsBusy() bool {
	return p.busy.Load() > 0
}

// Start runs the module's outbox workers. The first one drains pending messages on boot, then on every
// commit signal and every two seconds, and purges expired messages. The others have no timer: they wait
// for the signal only, so an idle module still polls the database once every two seconds.
func (p *Processor) Start(ctx context.Context) {
	p.running.Go(func() {
		ticker := time.NewTicker(2 * time.Second)
		defer ticker.Stop()
		for {
			p.drain(ctx)
			if now := time.Now(); now.After(p.nextPurge) {
				p.nextPurge = now.Add(retentionInterval)
				if purged, err := p.PurgeExpired(ctx); err != nil && ctx.Err() == nil {
					slog.WarnContext(ctx, "purging expired messages failed", "module", p.module, "error", err)
				} else if purged > 0 {
					slog.InfoContext(ctx, "purged expired outbox and inbox messages", "module", p.module, "count", purged)
				}
			}
			select {
			case <-ctx.Done():
				return
			case <-p.signal.ch:
			case <-ticker.C:
			}
		}
	})
	for range p.workers - 1 {
		p.running.Go(func() {
			for {
				select {
				case <-ctx.Done():
					return
				case <-p.signal.ch:
				}
				p.drain(ctx)
			}
		})
	}
}

// Wait blocks until every worker started by Start has returned after its context was cancelled.
func (p *Processor) Wait() {
	p.running.Wait()
}

func (p *Processor) drain(ctx context.Context) {
	if err := p.ProcessPending(ctx); err != nil && ctx.Err() == nil {
		slog.ErrorContext(ctx, "outbox processing failed", "module", p.module, "error", err)
	}
}

// PurgeExpired deletes processed outbox messages and inbox records older than RetentionDays, in batches.
func (p *Processor) PurgeExpired(ctx context.Context) (int, error) {
	if p.opts.RetentionDays <= 0 {
		return 0, nil
	}
	purged := 0
	for _, sql := range []string{p.sql.purgeOutbox, p.sql.purgeInbox} {
		for {
			var deleted int
			if err := p.pool.QueryRow(ctx, sql, p.opts.RetentionDays).Scan(&deleted); err != nil {
				return purged, err
			}
			purged += deleted
			if deleted < retentionBatchSize {
				break
			}
		}
	}
	return purged, nil
}

// ProcessPending dispatches batches until no message is due.
func (p *Processor) ProcessPending(ctx context.Context) error {
	p.busy.Add(1)
	defer p.busy.Add(-1)
	for {
		more, err := p.processBatch(ctx)
		if err != nil || !more {
			return err
		}
	}
}

type message struct {
	id          uuid.UUID
	eventType   string
	content     []byte
	traceParent *string
	attempts    int
}

// processBatch claims and dispatches one batch. It reports whether another batch may be due.
func (p *Processor) processBatch(ctx context.Context) (bool, error) {
	tx, err := p.pool.Begin(ctx)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, p.sql.claim, batchSize, p.opts.MaxAttempts)
	if err != nil {
		return false, err
	}
	batch, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (message, error) {
		var m message
		err := row.Scan(&m.id, &m.eventType, &m.content, &m.traceParent, &m.attempts)
		return m, err
	})
	if err != nil {
		return false, err
	}
	// A full batch probably left messages behind: wake one more worker before dispatching this batch,
	// so the number of busy workers grows with the backlog.
	if len(batch) == batchSize && p.workers > 1 {
		p.signal.Notify()
	}

	failed := 0
	for _, msg := range batch {
		dispatchErr, err := p.dispatch(ctx, tx, msg)
		if err != nil {
			return false, err
		}
		if dispatchErr == nil {
			p.tracer.Metrics().Add(common.MetricOutboxDispatched, 1, map[string]string{"context": p.module})
			_, err = tx.Exec(ctx, p.sql.markProcessed, msg.id)
		} else {
			failed++
			p.tracer.Metrics().Add(common.MetricOutboxFailed, 1, map[string]string{"context": p.module})
			p.logFailure(ctx, msg, dispatchErr)
			_, err = tx.Exec(ctx, p.sql.markFailed, msg.id, truncate(dispatchErr.Error()), p.opts.RetryDelay)
		}
		if err != nil {
			return false, err
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return false, err
	}
	// A full batch may have left messages behind, and a failed message with no retry delay is due again at
	// once. Otherwise the outbox is drained and one more claim would only be an empty transaction.
	return len(batch) == batchSize || (failed > 0 && p.opts.RetryDelay <= 0), nil
}

// dispatch runs every handler that has not yet succeeded for msg. The first return value is the
// handler failure; the second is a database error that aborts the batch.
func (p *Processor) dispatch(ctx context.Context, tx pgx.Tx, msg message) (error, error) {
	eventType, ok := strings.CutSuffix(msg.eventType, typeVersion)
	handlers := p.handlers[eventType]
	if !ok || len(handlers) == 0 {
		return fmt.Errorf("unsupported outbox event type %q", msg.eventType), nil
	}

	// Only a retried message can have handlers that already ran (each is recorded once it succeeds).
	var done []string
	if msg.attempts > 0 {
		rows, err := tx.Query(ctx, p.sql.consumers, msg.id)
		if err != nil {
			return nil, err
		}
		if done, err = pgx.CollectRows(rows, pgx.RowTo[string]); err != nil {
			return nil, err
		}
	}

	traceParent := ""
	if msg.traceParent != nil {
		traceParent = *msg.traceParent
	}
	msgCtx := common.WithTraceParent(ctx, traceParent)

	for _, h := range handlers {
		if contains(done, h.Name) {
			continue
		}
		start := time.Now().UTC()
		handlerErr := dispatchRecovering(msgCtx, h, msg.content)
		errText := ""
		if handlerErr != nil {
			errText = handlerErr.Error()
		}
		p.tracer.RecordSpan("dispatch "+p.module+"."+h.Name, common.SpanKindInternal, traceParent, start, time.Now().UTC(), map[string]string{
			"modular_monolith.module":       p.module,
			"modular_monolith.outbox.id":    msg.id.String(),
			"modular_monolith.outbox.event": msg.eventType,
		}, errText)
		if handlerErr != nil {
			return handlerErr, nil
		}
		if _, err := tx.Exec(ctx, p.sql.insertConsumer, msg.id, h.Name); err != nil {
			return nil, err
		}
	}
	return nil, nil
}

// dispatchRecovering runs one handler and turns a panic into an error, so the message is retried and
// parked like any other failure instead of ending the process.
func dispatchRecovering(ctx context.Context, h Handler, raw []byte) (err error) {
	defer func() {
		if recovered := recover(); recovered != nil {
			slog.ErrorContext(ctx, "outbox handler panicked", "handler", h.Name, "panic", recovered, "stack", string(debug.Stack()))
			err = fmt.Errorf("handler %s panicked: %v", h.Name, recovered)
		}
	}()
	return h.Dispatch(ctx, raw)
}

func (p *Processor) logFailure(ctx context.Context, msg message, err error) {
	attempt := msg.attempts + 1
	if attempt >= p.opts.MaxAttempts {
		slog.ErrorContext(ctx, "outbox message exhausted its attempts and stays parked",
			"module", p.module, "messageId", msg.id, "type", msg.eventType, "attempts", attempt, "error", err)
		return
	}
	slog.WarnContext(ctx, "outbox message failed; retrying later",
		"module", p.module, "messageId", msg.id, "type", msg.eventType, "attempt", attempt, "retryIn", p.opts.RetryDelay, "error", err)
}

func contains(values []string, v string) bool {
	for _, x := range values {
		if x == v {
			return true
		}
	}
	return false
}

// truncate cuts s to at most maxErrorLength bytes without splitting a UTF-8 sequence, and replaces any
// invalid byte, because PostgreSQL rejects text that is not valid UTF-8.
func truncate(s string) string {
	s = strings.ToValidUTF8(s, "?")
	if len(s) <= maxErrorLength {
		return s
	}
	cut := maxErrorLength
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}
