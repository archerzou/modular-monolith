// Package inbox makes integration event handlers idempotent per subscription.
package inbox

import (
	"context"
	"encoding/json"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
)

// Handle runs work once per (event, consumer) inside the consumer module's transaction.
//
// It claims the delivery first: the insert into inbox_message_consumers either adds the row or,
// if it already exists, affects none, and the duplicate is skipped. The primary key is the lock: a
// concurrent duplicate blocks on it until the first transaction commits (then skips) or rolls back
// (then runs). The inbox message, the claim and the handler's writes commit together.
func Handle(
	ctx context.Context,
	pool *pgxpool.Pool,
	schema string,
	consumer string,
	evt eventbus.IntegrationEvent,
	work func(ctx context.Context, tx pgx.Tx) error,
) error {
	claim := `INSERT INTO ` + common.QualifiedTable(schema, "inbox_message_consumers") + ` (inbox_message_id, name)
		VALUES ($1, $2) ON CONFLICT DO NOTHING`
	record := `INSERT INTO ` + common.QualifiedTable(schema, "inbox_messages") + ` (id, type, content, occurred_on_utc, processed_on_utc)
		VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`

	return common.ExecuteWithNewTx(ctx, pool, func(txCtx context.Context, tx pgx.Tx) error {
		tag, err := tx.Exec(txCtx, claim, evt.EventID(), consumer)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return nil
		}

		payload, err := json.Marshal(evt)
		if err != nil {
			return err
		}
		topic := eventbus.BuildTopicName(evt.EventTypeName())
		if _, err := tx.Exec(txCtx, record, evt.EventID(), topic, payload, evt.OccurredOnUTC(), time.Now().UTC()); err != nil {
			return err
		}
		return work(txCtx, tx)
	})
}

// Subscribe registers a typed integration event handler whose deliveries go through Handle.
func Subscribe[E eventbus.IntegrationEvent](
	subs *eventbus.Subscriptions,
	pool *pgxpool.Pool,
	schema string,
	consumer string,
	handlerName string,
	handle func(ctx context.Context, tx pgx.Tx, evt E) error,
) {
	eventbus.Subscribe(subs, consumer, handlerName, func(ctx context.Context, evt E) error {
		return Handle(ctx, pool, schema, consumer, evt, func(txCtx context.Context, tx pgx.Tx) error {
			return handle(txCtx, tx, evt)
		})
	})
}
