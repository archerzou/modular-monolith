package database

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sort"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

// DB is the inventory module database: aggregate persistence, row locks and outbox writes.
type DB struct {
	pool   *pgxpool.Pool
	signal *outbox.Signal
}

func NewDB(pool *pgxpool.Pool, signal *outbox.Signal) *DB {
	return &DB{pool: pool, signal: signal}
}

func (s *DB) ExecuteInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	if _, _, ok := common.AmbientTx(ctx); ok {
		return fn(ctx)
	}
	return common.ExecuteWithNewTx(ctx, s.pool, func(txCtx context.Context, _ pgx.Tx) error { return fn(txCtx) })
}

func (s *DB) GetStockItem(ctx context.Context, productID uuid.UUID) (*invdomain.StockItem, error) {
	const sql = `
		SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc, xmin::text
		FROM inventory.stock_items
		WHERE product_id = $1`

	var row pgx.Row
	if tx, _, ok := common.AmbientTx(ctx); ok {
		row = tx.QueryRow(ctx, sql, productID)
	} else {
		row = s.pool.QueryRow(ctx, sql, productID)
	}
	var item invdomain.StockItem
	err := row.Scan(
		&item.ID, &item.ProductID, &item.SKU, &item.ProductName,
		&item.QuantityOnHand, &item.QuantityReserved, &item.ReorderThreshold,
		&item.IsDiscontinued, &item.UpdatedAtUTC, &item.Xmin,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &item, nil
}

func (s *DB) InsertProvisionedStock(ctx context.Context, item *invdomain.StockItem, mv *invdomain.StockMovement) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		const insertItemSQL = `
			INSERT INTO inventory.stock_items (
				id, product_id, sku, product_name, quantity_on_hand, quantity_reserved,
				reorder_threshold, is_discontinued, updated_at_utc
			) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
			ON CONFLICT (product_id) DO NOTHING`
		tag, err := tx.Exec(
			ctx,
			insertItemSQL,
			item.ID, item.ProductID, item.SKU, item.ProductName,
			item.QuantityOnHand, item.QuantityReserved, item.ReorderThreshold,
			item.IsDiscontinued, item.UpdatedAtUTC,
		)
		if err != nil {
			return err
		}
		batch := &pgx.Batch{}
		if tag.RowsAffected() > 0 && mv != nil {
			queueMovement(batch, *mv)
		}
		events := item.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		item.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

// SaveStockMutation writes the stock item, its movement and its outbox events as one batch (one round trip).
func (s *DB) SaveStockMutation(ctx context.Context, item *invdomain.StockItem, mv *invdomain.StockMovement) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		batch := &pgx.Batch{}
		queueStockItemUpdate(batch, item)
		if mv != nil {
			queueMovement(batch, *mv)
		}
		events := item.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		item.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

func (s *DB) GetReservation(ctx context.Context, orderID uuid.UUID) (*invdomain.StockReservation, error) {
	tx, _, ok := common.AmbientTx(ctx)
	if !ok {
		return nil, fmt.Errorf("GetReservationByOrderID requires active transaction")
	}

	const sql = `
		SELECT id, order_id, order_number, recipient_name, shipping_street, shipping_city,
		       shipping_country, shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc
		FROM inventory.stock_reservations
		WHERE order_id = $1`
	var r invdomain.StockReservation
	var statusStr string
	err := tx.QueryRow(ctx, sql, orderID).Scan(
		&r.ID, &r.OrderID, &r.OrderNumber, &r.RecipientName,
		&r.ShippingStreet, &r.ShippingCity, &r.ShippingCountry, &r.ShippingPostalCode,
		&statusStr, &r.RejectionReason, &r.CreatedAtUTC, &r.UpdatedAtUTC,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r.Status = invdomain.ReservationStatus(statusStr)

	const linesSQL = `
		SELECT id, stock_reservation_id, product_id, sku, product_name, quantity
		FROM inventory.stock_reservation_lines
		WHERE stock_reservation_id = $1`
	rows, err := tx.Query(ctx, linesSQL, r.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var l invdomain.StockReservationLine
		if err := rows.Scan(&l.ID, &l.StockReservationID, &l.ProductID, &l.SKU, &l.ProductName, &l.Quantity); err != nil {
			return nil, err
		}
		r.Lines = append(r.Lines, l)
	}
	return &r, rows.Err()
}

// GetStockItemsForUpdate locks the stock rows of the given products in ascending product_id order,
// so concurrent reservations always acquire row locks in the same order and never deadlock.
func (s *DB) GetStockItemsForUpdate(ctx context.Context, productIDs []uuid.UUID) (map[uuid.UUID]*invdomain.StockItem, error) {
	productIDs = distinctSortedUUIDs(productIDs)
	result := make(map[uuid.UUID]*invdomain.StockItem, len(productIDs))
	if len(productIDs) == 0 {
		return result, nil
	}
	tx, _, ok := common.AmbientTx(ctx)
	if !ok {
		return nil, fmt.Errorf("GetStockItemsForUpdate requires active transaction")
	}

	const sql = `
		SELECT id, product_id, sku, product_name, quantity_on_hand, quantity_reserved, reorder_threshold, is_discontinued, updated_at_utc, xmin::text
		FROM inventory.stock_items
		WHERE product_id = ANY($1)
		ORDER BY product_id
		FOR UPDATE`

	rows, err := tx.Query(ctx, sql, productIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		item := &invdomain.StockItem{}
		if err := rows.Scan(
			&item.ID, &item.ProductID, &item.SKU, &item.ProductName,
			&item.QuantityOnHand, &item.QuantityReserved, &item.ReorderThreshold,
			&item.IsDiscontinued, &item.UpdatedAtUTC, &item.Xmin,
		); err != nil {
			return nil, err
		}
		result[item.ProductID] = item
	}
	return result, rows.Err()
}

// SaveReservationBatch writes the stock updates, their movements, the reservation with its lines and the
// outbox events as one batch: one round trip whatever the number of lines. The statements run in the order
// they are queued, and the first failure aborts the rest with the transaction.
func (s *DB) SaveReservationBatch(
	ctx context.Context,
	mutatedItems []*invdomain.StockItem,
	movements []invdomain.StockMovement,
	reservation *invdomain.StockReservation,
	isNewReservation bool,
) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		var allEvents []domain.DomainEvent
		batch := &pgx.Batch{}

		for _, item := range mutatedItems {
			queueStockItemUpdate(batch, item)
			allEvents = append(allEvents, item.DomainEvents()...)
			item.ClearDomainEvents()
		}

		for _, mv := range movements {
			queueMovement(batch, mv)
		}

		if isNewReservation {
			const insertResSQL = `
				INSERT INTO inventory.stock_reservations (
					id, order_id, order_number, recipient_name, shipping_street, shipping_city,
					shipping_country, shipping_postal_code, status, rejection_reason, created_at_utc, updated_at_utc
				) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`
			batch.Queue(
				insertResSQL,
				reservation.ID, reservation.OrderID, reservation.OrderNumber, reservation.RecipientName,
				reservation.ShippingStreet, reservation.ShippingCity, reservation.ShippingCountry, reservation.ShippingPostalCode,
				string(reservation.Status), reservation.RejectionReason, reservation.CreatedAtUTC, reservation.UpdatedAtUTC,
			)

			const insertLineSQL = `
				INSERT INTO inventory.stock_reservation_lines (
					id, stock_reservation_id, product_id, sku, product_name, quantity
				) VALUES ($1, $2, $3, $4, $5, $6)`
			for _, line := range reservation.Lines {
				batch.Queue(
					insertLineSQL,
					line.ID, line.StockReservationID, line.ProductID, line.SKU, line.ProductName, line.Quantity,
				)
			}
		} else {
			const updateResSQL = `
				UPDATE inventory.stock_reservations
				SET status = $2, updated_at_utc = $3
				WHERE id = $1`
			batch.Queue(updateResSQL, reservation.ID, string(reservation.Status), reservation.UpdatedAtUTC)
		}

		allEvents = append(allEvents, reservation.DomainEvents()...)
		reservation.ClearDomainEvents()

		if err := outbox.QueueEvents(ctx, batch, SchemaName, allEvents); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		if len(allEvents) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}

// queueStockItemUpdate queues the stock item update; it fails the batch if the row changed since it was read.
func queueStockItemUpdate(batch *pgx.Batch, item *invdomain.StockItem) {
	const sql = `
		UPDATE inventory.stock_items
		SET quantity_on_hand = $2,
		    quantity_reserved = $3,
		    reorder_threshold = $4,
		    is_discontinued = $5,
		    updated_at_utc = $6
		WHERE id = $1 AND xmin::text = $7`
	batch.Queue(
		sql,
		item.ID,
		item.QuantityOnHand,
		item.QuantityReserved,
		item.ReorderThreshold,
		item.IsDiscontinued,
		item.UpdatedAtUTC,
		item.Xmin,
	).Exec(func(tag pgconn.CommandTag) error {
		if tag.RowsAffected() == 0 {
			return fmt.Errorf("optimistic concurrency conflict updating inventory.stock_items id=%s", item.ID)
		}
		return nil
	})
}

func queueMovement(batch *pgx.Batch, mv invdomain.StockMovement) {
	const sql = `
		INSERT INTO inventory.stock_movements (
			id, stock_item_id, product_id, sku, movement_type, quantity_delta, reference, occurred_at_utc
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`
	batch.Queue(
		sql,
		mv.ID, mv.StockItemID, mv.ProductID, mv.SKU,
		string(mv.MovementType), mv.QuantityDelta, mv.Reference, mv.OccurredAtUTC,
	)
}

func distinctSortedUUIDs(ids []uuid.UUID) []uuid.UUID {
	seen := make(map[uuid.UUID]struct{}, len(ids))
	out := make([]uuid.UUID, 0, len(ids))
	for _, id := range ids {
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			out = append(out, id)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		return bytes.Compare(out[i][:], out[j][:]) < 0
	})
	return out
}

// LockOrder serializes inbox handlers for the same order inside the ambient transaction.
func LockOrder(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", orderID)
	return err
}

// WasOrderCancelled reports whether an order-cancelled event was already recorded for the order.
func WasOrderCancelled(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) (bool, error) {
	var cancelled bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM inventory.cancelled_orders WHERE order_id = $1)", orderID).Scan(&cancelled)
	return cancelled, err
}

// RecordCancellation remembers a cancelled order so a late order-placed event never reserves stock.
func RecordCancellation(ctx context.Context, tx pgx.Tx, orderID uuid.UUID) error {
	_, err := tx.Exec(ctx, "INSERT INTO inventory.cancelled_orders (order_id) VALUES ($1) ON CONFLICT DO NOTHING", orderID)
	return err
}

// LockProduct serializes the product-published and product-discontinued handlers of one product inside the
// ambient transaction, so each sees what the other wrote whichever is handled first.
func LockProduct(ctx context.Context, tx pgx.Tx, productID uuid.UUID) error {
	_, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1::uuid::text, 0))", productID)
	return err
}

// WasProductDiscontinued reports whether a product-discontinued event was already recorded for the product.
func WasProductDiscontinued(ctx context.Context, tx pgx.Tx, productID uuid.UUID) (bool, error) {
	var discontinued bool
	err := tx.QueryRow(ctx, "SELECT EXISTS(SELECT 1 FROM inventory.discontinued_products WHERE product_id = $1)", productID).Scan(&discontinued)
	return discontinued, err
}

// RecordDiscontinuation remembers a discontinued product so a late product-published event provisions its
// stock item as discontinued.
func RecordDiscontinuation(ctx context.Context, tx pgx.Tx, productID uuid.UUID) error {
	_, err := tx.Exec(ctx, "INSERT INTO inventory.discontinued_products (product_id) VALUES ($1) ON CONFLICT (product_id) DO NOTHING", productID)
	return err
}
