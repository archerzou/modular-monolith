package features

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

type GetStockItemsQuery struct {
	LowStockOnly bool
	Page         int
	PageSize     int
}

type GetStockItemsHandler struct {
	pool *pgxpool.Pool
}

func NewGetStockItemsHandler(pool *pgxpool.Pool) *GetStockItemsHandler {
	return &GetStockItemsHandler{pool: pool}
}

func (h *GetStockItemsHandler) Handle(ctx context.Context, query GetStockItemsQuery) (domain.Result[domain.PagedList[StockItemResponse]], error) {
	page, pageSize, offset := domain.NormalizePaging(query.Page, query.PageSize)
	var filter common.QueryFilter
	if query.LowStockOnly {
		filter.Add("(s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued")
	}
	countSQL := `
		SELECT COUNT(*)::int FROM inventory.stock_items s
		` + filter.Where()
	pageSQL := `
		SELECT s.id, s.product_id, s.sku, s.product_name, s.quantity_on_hand, s.quantity_reserved,
		       (s.quantity_on_hand - s.quantity_reserved), s.reorder_threshold,
		       ((s.quantity_on_hand - s.quantity_reserved) <= s.reorder_threshold AND NOT s.is_discontinued),
		       s.is_discontinued, s.updated_at_utc
		FROM inventory.stock_items s
		` + filter.Where() + `
		ORDER BY s.sku ASC
		LIMIT ` + filter.Placeholder(1) + ` OFFSET ` + filter.Placeholder(2)

	var totalCount int
	items := make([]StockItemResponse, 0)

	// The count and the page go in one batch: one pooled connection and one round trip.
	batch := &pgx.Batch{}
	batch.Queue(countSQL, filter.Args()...).QueryRow(func(row pgx.Row) error {
		return row.Scan(&totalCount)
	})
	batch.Queue(pageSQL, filter.Args(pageSize, offset)...).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var id, pid uuid.UUID
			var r StockItemResponse
			var updatedAt time.Time
			if err := rows.Scan(
				&id, &pid, &r.SKU, &r.ProductName, &r.QuantityOnHand, &r.QuantityReserved,
				&r.AvailableQuantity, &r.ReorderThreshold, &r.IsLowStock, &r.IsDiscontinued, &updatedAt,
			); err != nil {
				return err
			}
			r.ID = id.String()
			r.ProductID = pid.String()
			r.UpdatedAtUTC = domain.FormatUTC(updatedAt)
			items = append(items, r)
		}
		return nil
	})
	if err := h.pool.SendBatch(ctx, batch).Close(); err != nil {
		return domain.Result[domain.PagedList[StockItemResponse]]{}, err
	}
	return domain.Success(domain.NewPagedList(items, page, pageSize, totalCount)), nil
}

func GetStockItemsEndpoint(h *GetStockItemsHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		lowStockOnly, _ := strconv.ParseBool(r.URL.Query().Get("lowStockOnly"))
		page, pageSize := web.PagingFromQuery(r)
		res, err := h.Handle(r.Context(), GetStockItemsQuery{LowStockOnly: lowStockOnly, Page: page, PageSize: pageSize})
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
