package features

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

type PurchaseOrderResponse struct {
	ID               uuid.UUID `json:"id"`
	ProductID        uuid.UUID `json:"productId"`
	SKU              string    `json:"sku"`
	ProductName      string    `json:"productName"`
	Supplier         string    `json:"supplier"`
	OrderedQuantity  int       `json:"orderedQuantity"`
	ReceivedQuantity int       `json:"receivedQuantity"`
	Status           string    `json:"status"`
	CreatedAtUTC     time.Time `json:"createdAtUtc"`
	UpdatedAtUTC     time.Time `json:"updatedAtUtc"`
}

type GetPurchaseOrdersHandler struct {
	pool *pgxpool.Pool
}

func NewGetPurchaseOrdersHandler(pool *pgxpool.Pool) *GetPurchaseOrdersHandler {
	return &GetPurchaseOrdersHandler{pool: pool}
}

func (h *GetPurchaseOrdersHandler) Handle(ctx context.Context, page, pageSize int) (domain.PagedList[PurchaseOrderResponse], error) {
	page, pageSize, offset := domain.NormalizePaging(page, pageSize)
	const pageSQL = `SELECT p.id, p.product_id, s.sku, s.product_name, p.supplier, p.ordered_quantity,
        p.received_quantity, p.status, p.created_at_utc, p.updated_at_utc
        FROM inventory.purchase_orders p JOIN inventory.stock_items s ON s.product_id=p.product_id
        ORDER BY p.created_at_utc DESC, p.id DESC
        LIMIT $1 OFFSET $2`

	var totalCount int
	items := make([]PurchaseOrderResponse, 0)

	// The count and the page go in one batch: one pooled connection and one round trip.
	batch := &pgx.Batch{}
	batch.Queue(`SELECT COUNT(*)::int FROM inventory.purchase_orders`).QueryRow(func(row pgx.Row) error {
		return row.Scan(&totalCount)
	})
	batch.Queue(pageSQL, pageSize, offset).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var order PurchaseOrderResponse
			err := rows.Scan(&order.ID, &order.ProductID, &order.SKU, &order.ProductName, &order.Supplier, &order.OrderedQuantity, &order.ReceivedQuantity, &order.Status, &order.CreatedAtUTC, &order.UpdatedAtUTC)
			if err != nil {
				return err
			}
			items = append(items, order)
		}
		return nil
	})
	if err := h.pool.SendBatch(ctx, batch).Close(); err != nil {
		return domain.PagedList[PurchaseOrderResponse]{}, err
	}
	return domain.NewPagedList(items, page, pageSize, totalCount), nil
}

func GetPurchaseOrdersEndpoint(h *GetPurchaseOrdersHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		page, pageSize := web.PagingFromQuery(r)
		result, err := h.Handle(r.Context(), page, pageSize)
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}

		web.WriteJSON(w, http.StatusOK, result)
	}
}
