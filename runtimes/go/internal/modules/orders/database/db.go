package database

import (
	"context"
	"errors"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
)

// DB is the orders module database: aggregate persistence and outbox writes.
type DB struct {
	pool   *pgxpool.Pool
	signal *outbox.Signal
}

func NewDB(pool *pgxpool.Pool, signal *outbox.Signal) *DB {
	return &DB{pool: pool, signal: signal}
}

// ExecuteInTx runs fn in one transaction (joining an ambient one), so GetOrder locks the row it reads.
func (s *DB) ExecuteInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if _, _, ok := common.AmbientTx(ctx); ok {
		return fn(ctx)
	}
	return common.ExecuteWithNewTx(ctx, s.pool, func(txCtx context.Context, _ pgx.Tx) error { return fn(txCtx) })
}

const (
	findOrderByIdempotencyKeySQL = `SELECT id FROM orders.orders WHERE customer_id = $1 AND idempotency_key = $2`
	getCustomerSQL               = `SELECT id, email, first_name, last_name, created_at_utc FROM orders.customers WHERE id = $1`
)

// FindOrderByIdempotencyKey returns the order a customer already placed with this key, if any.
func (s *DB) FindOrderByIdempotencyKey(ctx context.Context, customerID uuid.UUID, key string) (*uuid.UUID, error) {
	var id uuid.UUID
	err := s.pool.QueryRow(ctx, findOrderByIdempotencyKeySQL, customerID, key).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &id, nil
}

// GetCustomerAndReplayedOrder reads the customer and, when the request carries an idempotency key, the order
// already placed with that key. Both statements go in one batch: one pooled connection and one round trip.
func (s *DB) GetCustomerAndReplayedOrder(ctx context.Context, customerID uuid.UUID, idempotencyKey *string) (*orddomain.Customer, *uuid.UUID, error) {
	var customer *orddomain.Customer
	var replayed *uuid.UUID

	batch := &pgx.Batch{}
	if idempotencyKey != nil {
		batch.Queue(findOrderByIdempotencyKeySQL, customerID, *idempotencyKey).QueryRow(func(row pgx.Row) error {
			var id uuid.UUID
			err := row.Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return nil
			}
			replayed = &id
			return err
		})
	}
	batch.Queue(getCustomerSQL, customerID).QueryRow(func(row pgx.Row) error {
		var c orddomain.Customer
		err := row.Scan(&c.ID, &c.Email, &c.FirstName, &c.LastName, &c.CreatedAtUTC)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		customer = &c
		return err
	})
	if err := s.pool.SendBatch(ctx, batch).Close(); err != nil {
		return nil, nil, err
	}
	return customer, replayed, nil
}

// IsIdempotencyKeyConflict reports whether err is the unique violation of (customer_id, idempotency_key).
func IsIdempotencyKeyConflict(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == "ix_orders_customer_id_idempotency_key"
}

// UpsertCustomer projects a Users event into orders.customers. The newest profile wins: an event older than the
// one already applied changes nothing, so the events may be handled in any order.
func (s *DB) UpsertCustomer(ctx context.Context, c *orddomain.Customer, profileUpdatedAtUTC time.Time) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, _ func(func())) error {
		const sql = `
			INSERT INTO orders.customers AS c (id, email, first_name, last_name, created_at_utc, profile_updated_at_utc)
			VALUES ($1, $2, $3, $4, $5, $6)
			ON CONFLICT (id) DO UPDATE
			SET email = EXCLUDED.email, first_name = EXCLUDED.first_name, last_name = EXCLUDED.last_name,
			    profile_updated_at_utc = EXCLUDED.profile_updated_at_utc
			WHERE c.profile_updated_at_utc IS NULL OR c.profile_updated_at_utc <= EXCLUDED.profile_updated_at_utc`
		_, err := tx.Exec(ctx, sql, c.ID, c.Email, c.FirstName, c.LastName, c.CreatedAtUTC, profileUpdatedAtUTC.UTC())
		return err
	})
}

func (s *DB) GetOrder(ctx context.Context, id uuid.UUID) (*orddomain.Order, error) {
	const sql = `
		SELECT id, order_number, customer_id, customer_name, customer_email,
		       shipping_street, shipping_city, shipping_country, shipping_postal_code,
		       currency, total_amount, status, carrier, tracking_code,
		       rejection_reason, cancellation_reason, idempotency_key, fulfilment_started_at_utc,
		       created_at_utc, updated_at_utc
		FROM orders.orders
		WHERE id = $1`

	var o orddomain.Order
	var statusStr string
	var err error
	if tx, _, ok := common.AmbientTx(ctx); ok {
		err = tx.QueryRow(ctx, sql+" FOR UPDATE", id).Scan(
			&o.ID, &o.OrderNumber, &o.CustomerID, &o.CustomerName, &o.CustomerEmail,
			&o.ShippingStreet, &o.ShippingCity, &o.ShippingCountry, &o.ShippingPostalCode,
			&o.Currency, &o.TotalAmount, &statusStr, &o.Carrier, &o.TrackingCode,
			&o.RejectionReason, &o.CancellationReason, &o.IdempotencyKey, &o.FulfilmentStartedAtUTC,
			&o.CreatedAtUTC, &o.UpdatedAtUTC,
		)
	} else {
		err = s.pool.QueryRow(ctx, sql, id).Scan(
			&o.ID, &o.OrderNumber, &o.CustomerID, &o.CustomerName, &o.CustomerEmail,
			&o.ShippingStreet, &o.ShippingCity, &o.ShippingCountry, &o.ShippingPostalCode,
			&o.Currency, &o.TotalAmount, &statusStr, &o.Carrier, &o.TrackingCode,
			&o.RejectionReason, &o.CancellationReason, &o.IdempotencyKey, &o.FulfilmentStartedAtUTC,
			&o.CreatedAtUTC, &o.UpdatedAtUTC,
		)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	o.Status = orddomain.OrderStatus(statusStr)
	return &o, nil
}

// InsertOrderWithOptionalCustomer writes the order, its lines and its outbox events as one batch: one round
// trip whatever the size of the order.
func (s *DB) InsertOrderWithOptionalCustomer(ctx context.Context, newCustomer *orddomain.Customer, order *orddomain.Order) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		batch := &pgx.Batch{}
		if newCustomer != nil {
			const custSQL = `
				INSERT INTO orders.customers (id, email, first_name, last_name, created_at_utc)
				VALUES ($1, $2, $3, $4, $5)
				ON CONFLICT (id) DO NOTHING`
			batch.Queue(custSQL, newCustomer.ID, newCustomer.Email, newCustomer.FirstName, newCustomer.LastName, newCustomer.CreatedAtUTC)
		}

		const orderSQL = `
			INSERT INTO orders.orders (
				id, order_number, customer_id, customer_name, customer_email,
				shipping_street, shipping_city, shipping_country, shipping_postal_code,
				currency, total_amount, status, carrier, tracking_code,
				rejection_reason, cancellation_reason, idempotency_key, created_at_utc, updated_at_utc
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)`
		batch.Queue(
			orderSQL,
			order.ID, order.OrderNumber, order.CustomerID, order.CustomerName, order.CustomerEmail,
			order.ShippingStreet, order.ShippingCity, order.ShippingCountry, order.ShippingPostalCode,
			order.Currency, order.TotalAmount, string(order.Status), order.Carrier, order.TrackingCode,
			order.RejectionReason, order.CancellationReason, order.IdempotencyKey, order.CreatedAtUTC, order.UpdatedAtUTC,
		)

		const itemSQL = `
			INSERT INTO orders.order_items (
				id, order_id, product_id, sku, product_name, quantity, unit_price, line_total
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`
		for _, it := range order.Items {
			batch.Queue(itemSQL, it.ID, it.OrderID, it.ProductID, it.SKU, it.ProductName, it.Quantity, it.UnitPrice, it.LineTotal)
		}

		events := order.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		order.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

// SaveOrder writes the order and its outbox events as one batch (one round trip).
func (s *DB) SaveOrder(ctx context.Context, order *orddomain.Order) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		const sql = `
			UPDATE orders.orders
			SET status = $2,
			    carrier = $3,
			    tracking_code = $4,
			    rejection_reason = $5,
			    cancellation_reason = $6,
			    fulfilment_started_at_utc = $7,
			    updated_at_utc = $8
			WHERE id = $1`
		batch := &pgx.Batch{}
		batch.Queue(
			sql,
			order.ID,
			string(order.Status),
			order.Carrier,
			order.TrackingCode,
			order.RejectionReason,
			order.CancellationReason,
			order.FulfilmentStartedAtUTC,
			order.UpdatedAtUTC,
		)

		events := order.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		order.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}
