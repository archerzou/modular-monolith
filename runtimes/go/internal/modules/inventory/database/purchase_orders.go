package database

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

func purchaseOrderTx(ctx context.Context) (pgx.Tx, error) {
	tx, _, ok := common.AmbientTx(ctx)
	if !ok {
		return nil, errors.New("purchase order writes require an active transaction")
	}
	return tx, nil
}

func (s *DB) InsertPurchaseOrder(ctx context.Context, order *invdomain.PurchaseOrder) error {
	tx, err := purchaseOrderTx(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO inventory.purchase_orders
        (id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, order.ID, order.ProductID, order.Supplier, order.OrderedQuantity, order.ReceivedQuantity, order.Status, order.CreatedAtUTC, order.UpdatedAtUTC)
	return err
}

func (s *DB) GetPurchaseOrderForUpdate(ctx context.Context, id uuid.UUID) (*invdomain.PurchaseOrder, error) {
	tx, err := purchaseOrderTx(ctx)
	if err != nil {
		return nil, err
	}
	var order invdomain.PurchaseOrder
	err = tx.QueryRow(ctx, `SELECT id, product_id, supplier, ordered_quantity, received_quantity, status, created_at_utc, updated_at_utc
        FROM inventory.purchase_orders WHERE id=$1 FOR UPDATE`, id).Scan(&order.ID, &order.ProductID, &order.Supplier, &order.OrderedQuantity, &order.ReceivedQuantity, &order.Status, &order.CreatedAtUTC, &order.UpdatedAtUTC)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return &order, err
}

func (s *DB) GetReceiptQuantity(ctx context.Context, id uuid.UUID, reference string) (int, error) {
	tx, err := purchaseOrderTx(ctx)
	if err != nil {
		return 0, err
	}
	var quantity int
	err = tx.QueryRow(ctx, `SELECT quantity FROM inventory.purchase_order_receipts WHERE purchase_order_id=$1 AND receipt_reference=$2`, id, reference).Scan(&quantity)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return quantity, err
}

func (s *DB) InsertReceipt(ctx context.Context, id uuid.UUID, receipt invdomain.PurchaseReceipt) error {
	tx, err := purchaseOrderTx(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO inventory.purchase_order_receipts
        (purchase_order_id, receipt_reference, quantity) VALUES ($1,$2,$3)`, id, receipt.Reference, receipt.Quantity)
	return err
}

func (s *DB) UpdatePurchaseOrder(ctx context.Context, order *invdomain.PurchaseOrder) error {
	tx, err := purchaseOrderTx(ctx)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE inventory.purchase_orders SET status=$2, received_quantity=$3, updated_at_utc=$4 WHERE id=$1`, order.ID, order.Status, order.ReceivedQuantity, order.UpdatedAtUTC)
	return err
}
