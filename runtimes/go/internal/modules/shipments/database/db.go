package database

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

// DB is the shipments module database: aggregate persistence, outbox writes and saga locks.
type DB struct {
	pool   *pgxpool.Pool
	signal *outbox.Signal
}

func NewDB(pool *pgxpool.Pool, signal *outbox.Signal) *DB {
	return &DB{pool: pool, signal: signal}
}

func (s *DB) GetShipment(ctx context.Context, id uuid.UUID) (*shpdomain.Shipment, error) {
	const sql = `
		SELECT id, shipment_number, order_id, order_number, recipient_name,
		       shipping_street, shipping_city, shipping_country, shipping_postal_code,
		       status, carrier, tracking_code, created_at_utc, updated_at_utc,
		       dispatched_at_utc, delivered_at_utc
		FROM shipments.shipments
		WHERE id = $1`
	return s.loadShipment(ctx, sql, id)
}

func (s *DB) GetShipmentByOrder(ctx context.Context, orderID uuid.UUID) (*shpdomain.Shipment, error) {
	const sql = `
		SELECT id, shipment_number, order_id, order_number, recipient_name,
		       shipping_street, shipping_city, shipping_country, shipping_postal_code,
		       status, carrier, tracking_code, created_at_utc, updated_at_utc,
		       dispatched_at_utc, delivered_at_utc
		FROM shipments.shipments
		WHERE order_id = $1`
	return s.loadShipment(ctx, sql, orderID)
}

func (s *DB) loadShipment(ctx context.Context, query string, arg any) (*shpdomain.Shipment, error) {
	var sh shpdomain.Shipment
	var statusStr string
	var err error
	if tx, _, ok := common.AmbientTx(ctx); ok {
		err = tx.QueryRow(ctx, query+" FOR UPDATE", arg).Scan(
			&sh.ID, &sh.ShipmentNumber, &sh.OrderID, &sh.OrderNumber, &sh.RecipientName,
			&sh.ShippingStreet, &sh.ShippingCity, &sh.ShippingCountry, &sh.ShippingPostalCode,
			&statusStr, &sh.Carrier, &sh.TrackingCode, &sh.CreatedAtUTC, &sh.UpdatedAtUTC,
			&sh.DispatchedAtUTC, &sh.DeliveredAtUTC,
		)
	} else {
		err = s.pool.QueryRow(ctx, query, arg).Scan(
			&sh.ID, &sh.ShipmentNumber, &sh.OrderID, &sh.OrderNumber, &sh.RecipientName,
			&sh.ShippingStreet, &sh.ShippingCity, &sh.ShippingCountry, &sh.ShippingPostalCode,
			&statusStr, &sh.Carrier, &sh.TrackingCode, &sh.CreatedAtUTC, &sh.UpdatedAtUTC,
			&sh.DispatchedAtUTC, &sh.DeliveredAtUTC,
		)
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	sh.Status = shpdomain.ShipmentStatus(statusStr)
	return &sh, nil
}

func (s *DB) InsertShipment(ctx context.Context, sh *shpdomain.Shipment) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		const sql = `
			INSERT INTO shipments.shipments (
				id, shipment_number, order_id, order_number, recipient_name,
				shipping_street, shipping_city, shipping_country, shipping_postal_code,
				status, carrier, tracking_code, created_at_utc, updated_at_utc,
				dispatched_at_utc, delivered_at_utc, customer_id
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
			ON CONFLICT (order_id) DO NOTHING`
		tag, err := tx.Exec(
			ctx,
			sql,
			sh.ID, sh.ShipmentNumber, sh.OrderID, sh.OrderNumber, sh.RecipientName,
			sh.ShippingStreet, sh.ShippingCity, sh.ShippingCountry, sh.ShippingPostalCode,
			string(sh.Status), sh.Carrier, sh.TrackingCode, sh.CreatedAtUTC, sh.UpdatedAtUTC,
			sh.DispatchedAtUTC, sh.DeliveredAtUTC, sh.CustomerID,
		)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return nil
		}

		// The lines and the outbox events go in one batch: one round trip whatever the size of the shipment.
		const itemSQL = `
			INSERT INTO shipments.shipment_items (id, shipment_id, product_id, sku, product_name, quantity)
			VALUES ($1, $2, $3, $4, $5, $6)`
		batch := &pgx.Batch{}
		for _, it := range sh.Items {
			batch.Queue(itemSQL, it.ID, it.ShipmentID, it.ProductID, it.SKU, it.ProductName, it.Quantity)
		}

		events := sh.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		sh.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

// ChangeShipment applies a warehouse transition with a compare-and-set on the status it read: the shipment is
// read without a lock, and the write only lands if no other request moved it in the meantime. The request that
// loses the race gets Shipments.ChangedConcurrently (409) instead of overwriting the winner and raising its
// events a second time, and a transition the domain refuses never opens a transaction.
func (s *DB) ChangeShipment(
	ctx context.Context,
	id uuid.UUID,
	change func(sh *shpdomain.Shipment) domain.Result[struct{}],
) (domain.Result[struct{}], error) {
	sh, err := s.GetShipment(ctx, id)
	if err != nil {
		return domain.Result[struct{}]{}, err
	}
	if sh == nil {
		return domain.FailureUnit(shpdomain.ErrShipmentNotFound(id)), nil
	}
	readStatus := sh.Status
	if res := change(sh); res.IsFailure() {
		return res, nil
	}

	result := domain.SuccessUnit()
	err = common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		const sql = `
			UPDATE shipments.shipments
			SET status = $2,
			    carrier = $3,
			    tracking_code = $4,
			    updated_at_utc = $5,
			    dispatched_at_utc = $6,
			    delivered_at_utc = $7
			WHERE id = $1 AND status = $8`
		tag, err := tx.Exec(
			ctx,
			sql,
			sh.ID, string(sh.Status), sh.Carrier, sh.TrackingCode,
			sh.UpdatedAtUTC, sh.DispatchedAtUTC, sh.DeliveredAtUTC, string(readStatus),
		)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			result = domain.FailureUnit(shpdomain.ErrShipmentChangedConcurrently(id))
			return nil
		}

		events := sh.DomainEvents()
		if err := outbox.InsertEvents(ctx, tx, SchemaName, events); err != nil {
			return err
		}
		sh.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
	if err != nil {
		return domain.Result[struct{}]{}, err
	}
	return result, nil
}

func (s *DB) SaveShipment(ctx context.Context, sh *shpdomain.Shipment) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		const sql = `
			UPDATE shipments.shipments
			SET status = $2,
			    carrier = $3,
			    tracking_code = $4,
			    updated_at_utc = $5,
			    dispatched_at_utc = $6,
			    delivered_at_utc = $7
			WHERE id = $1`
		if _, err := tx.Exec(
			ctx,
			sql,
			sh.ID, string(sh.Status), sh.Carrier, sh.TrackingCode,
			sh.UpdatedAtUTC, sh.DispatchedAtUTC, sh.DeliveredAtUTC,
		); err != nil {
			return err
		}

		events := sh.DomainEvents()
		if err := outbox.InsertEvents(ctx, tx, SchemaName, events); err != nil {
			return err
		}
		sh.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

// LockOrder serializes inbox handlers for the same order inside the ambient transaction.
func LockOrder(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", orderID)
	return err
}

// WasOrderCancelled reports whether an order-cancelled event was already recorded for the order.
func WasOrderCancelled(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) (bool, error) {
	var cancelled bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM shipments.cancelled_orders WHERE order_id = $1)", orderID).Scan(&cancelled)
	return cancelled, err
}

// RecordCancellation remembers a cancelled order so a late stock reservation never creates a shipment.
func RecordCancellation(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) error {
	_, err := tx.Exec(ctx, "INSERT INTO shipments.cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING", orderID)
	return err
}
