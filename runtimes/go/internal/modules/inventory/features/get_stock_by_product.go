package features

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

type GetStockByProductQuery struct {
	ProductID uuid.UUID
}

type StockItemResponse struct {
	ID                string `json:"id"`
	ProductID         string `json:"productId"`
	SKU               string `json:"sku"`
	ProductName       string `json:"productName"`
	QuantityOnHand    int    `json:"quantityOnHand"`
	QuantityReserved  int    `json:"quantityReserved"`
	AvailableQuantity int    `json:"availableQuantity"`
	ReorderThreshold  int    `json:"reorderThreshold"`
	IsLowStock        bool   `json:"isLowStock"`
	IsDiscontinued    bool   `json:"isDiscontinued"`
	UpdatedAtUTC      string `json:"updatedAtUtc"`
}

type GetStockByProductHandler struct {
	pool *pgxpool.Pool
}

func NewGetStockByProductHandler(pool *pgxpool.Pool) *GetStockByProductHandler {
	return &GetStockByProductHandler{pool: pool}
}

func (h *GetStockByProductHandler) Handle(ctx context.Context, query GetStockByProductQuery) (domain.Result[StockItemResponse], error) {
	item, err := queryStockByProductID(ctx, h.pool, query.ProductID)
	if err != nil {
		return domain.Result[StockItemResponse]{}, err
	}
	if item == nil {
		return domain.Failure[StockItemResponse](invdomain.ErrStockItemNotFound(query.ProductID)), nil
	}
	return domain.Success(*item), nil
}

func GetStockByProductEndpoint(h *GetStockByProductHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		productID, ok := web.ParsePathUUID(w, r, "productId")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), GetStockByProductQuery{ProductID: productID})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}
		web.WriteJSON(w, http.StatusOK, res.Value())
	}
}

func queryStockByProductID(ctx context.Context, pool *pgxpool.Pool, productID uuid.UUID) (*StockItemResponse, error) {
	const sql = `
		SELECT s.id, s.product_id, s.sku, s.product_name, s.quantity_on_hand, s.quantity_reserved,
		       (s.quantity_on_hand - s.quantity_reserved), s.reorder_threshold,
		       ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued),
		       s.is_discontinued, s.updated_at_utc
		FROM inventory.stock_items s
		WHERE s.product_id = $1`

	var id, pid uuid.UUID
	var r StockItemResponse
	var updatedAt time.Time
	err := pool.QueryRow(ctx, sql, productID).Scan(
		&id, &pid, &r.SKU, &r.ProductName, &r.QuantityOnHand, &r.QuantityReserved,
		&r.AvailableQuantity, &r.ReorderThreshold, &r.IsLowStock, &r.IsDiscontinued, &updatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r.ID = id.String()
	r.ProductID = pid.String()
	r.UpdatedAtUTC = domain.FormatUTC(updatedAt)
	return &r, nil
}
