package features

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

type SearchProductsQuery struct {
	Search     string
	CategoryID *uuid.UUID
	Status     string
	Page       int
	PageSize   int
}

type SearchProductsHandler struct {
	pool *pgxpool.Pool
}

func NewSearchProductsHandler(pool *pgxpool.Pool) *SearchProductsHandler {
	return &SearchProductsHandler{pool: pool}
}

func (h *SearchProductsHandler) Handle(ctx context.Context, query SearchProductsQuery) (domain.Result[domain.PagedList[ProductResponse]], error) {
	page, pageSize, offset := domain.NormalizePaging(query.Page, query.PageSize)
	paged, err := searchProducts(ctx, h.pool, query.Search, query.CategoryID, query.Status, page, pageSize, offset)
	if err != nil {
		return domain.Result[domain.PagedList[ProductResponse]]{}, err
	}
	return domain.Success(paged), nil
}

func SearchProductsEndpoint(h *SearchProductsHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		search := q.Get("search")
		status := q.Get("status")

		var categoryID *uuid.UUID
		if rawCat := strings.TrimSpace(q.Get("categoryId")); rawCat != "" {
			parsed, err := uuid.Parse(rawCat)
			if err == nil && parsed != uuid.Nil {
				categoryID = &parsed
			}
		}

		page := 1
		if p, err := strconv.Atoi(q.Get("page")); err == nil && p > 0 {
			page = p
		}
		pageSize := 25
		if ps, err := strconv.Atoi(q.Get("pageSize")); err == nil {
			pageSize = ps
		}

		res, err := h.Handle(r.Context(), SearchProductsQuery{Search: search, CategoryID: categoryID, Status: status, Page: page, PageSize: pageSize})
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

func searchProducts(
	ctx context.Context,
	pool *pgxpool.Pool,
	search string,
	categoryID *uuid.UUID,
	status string,
	page, pageSize, offset int,
) (domain.PagedList[ProductResponse], error) {
	var filter common.QueryFilter
	if categoryID != nil {
		filter.AddValue("p.category_id = $?", *categoryID)
	}
	if st := strings.TrimSpace(status); st != "" {
		filter.AddValue("p.status = $?", st)
	}
	searching := false
	if term := strings.TrimSpace(search); term != "" {
		filter.AddValue("(p.name ILIKE $? OR p.sku ILIKE $?)", "%"+term+"%")
		searching = true
	}

	countSQL := `
		SELECT COUNT(*)::int
		FROM catalog.products p
		` + filter.Where()
	itemsSQL := `
		SELECT p.id, p.category_id, c.name, p.sku, p.name, p.description, p.unit_price,
		       p.currency, p.weight_grams, 
		       p.status, p.created_at_utc, p.updated_at_utc
		FROM catalog.products p
		JOIN catalog.categories c ON c.id = p.category_id
		` + filter.Where() + `
		ORDER BY p.created_at_utc DESC
		LIMIT ` + filter.Placeholder(1) + ` OFFSET ` + filter.Placeholder(2)

	var totalCount int
	items := make([]ProductResponse, 0)

	// The count and the page go in one batch: one pooled connection and one round trip.
	batch := &pgx.Batch{}
	if searching {
		// The best plan for a text search depends on the term (the trigram indexes for a selective one,
		// a scan for a broad one), so a search is planned for its term instead of reusing a cached plan.
		batch.Queue("BEGIN")
		batch.Queue("SET LOCAL plan_cache_mode = force_custom_plan")
	}
	batch.Queue(countSQL, filter.Args()...).QueryRow(func(row pgx.Row) error {
		return row.Scan(&totalCount)
	})
	batch.Queue(itemsSQL, filter.Args(pageSize, offset)...).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var pid, cid uuid.UUID
			var r ProductResponse
			var createdAt, updatedAt time.Time
			if err := rows.Scan(
				&pid,
				&cid,
				&r.CategoryName,
				&r.SKU,
				&r.Name,
				&r.Description,
				&r.UnitPrice,
				&r.Currency,
				&r.WeightGrams,
				&r.Status,
				&createdAt,
				&updatedAt,
			); err != nil {
				return err
			}
			r.ID = pid.String()
			r.CategoryID = cid.String()
			r.UnitPrice = domain.RoundMoney(r.UnitPrice)
			r.CreatedAtUTC = domain.FormatUTC(createdAt)
			r.UpdatedAtUTC = domain.FormatUTC(updatedAt)
			items = append(items, r)
		}
		return nil
	})
	if searching {
		batch.Queue("COMMIT")
	}
	if err := pool.SendBatch(ctx, batch).Close(); err != nil {
		return domain.PagedList[ProductResponse]{}, err
	}
	return domain.NewPagedList(items, page, pageSize, totalCount), nil
}
