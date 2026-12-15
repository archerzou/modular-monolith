package features

import (
	"context"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

type GetCategoriesQuery struct{}

type CategoryResponse struct {
	ID           string `json:"id"`
	Slug         string `json:"slug"`
	Name         string `json:"name"`
	Description  string `json:"description"`
	ProductCount int    `json:"productCount"`
	CreatedAtUTC string `json:"createdAtUtc"`
}

type GetCategoriesHandler struct {
	pool *pgxpool.Pool
}

func NewGetCategoriesHandler(pool *pgxpool.Pool) *GetCategoriesHandler {
	return &GetCategoriesHandler{pool: pool}
}

func (h *GetCategoriesHandler) Handle(ctx context.Context, _ GetCategoriesQuery) (domain.Result[[]CategoryResponse], error) {
	cats, err := queryCategories(ctx, h.pool)
	if err != nil {
		return domain.Result[[]CategoryResponse]{}, err
	}
	if cats == nil {
		cats = make([]CategoryResponse, 0)
	}
	return domain.Success(cats), nil
}

func GetCategoriesEndpoint(h *GetCategoriesHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		res, err := h.Handle(r.Context(), GetCategoriesQuery{})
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

func queryCategories(ctx context.Context, pool *pgxpool.Pool) ([]CategoryResponse, error) {
	const sql = `
		SELECT c.id, c.slug, c.name, c.description, COUNT(p.id)::int, c.created_at_utc
		FROM catalog.categories c
		LEFT JOIN catalog.products p ON p.category_id = c.id
		GROUP BY c.id, c.slug, c.name, c.description, c.created_at_utc
		ORDER BY c.name ASC`

	rows, err := pool.Query(ctx, sql)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CategoryResponse, 0)
	for rows.Next() {
		var id uuid.UUID
		var slug, name, desc string
		var count int
		var createdAt time.Time
		if err := rows.Scan(&id, &slug, &name, &desc, &count, &createdAt); err != nil {
			return nil, err
		}
		out = append(out, CategoryResponse{
			ID:           id.String(),
			Slug:         slug,
			Name:         name,
			Description:  desc,
			ProductCount: count,
			CreatedAtUTC: domain.FormatUTC(createdAt),
		})
	}
	return out, rows.Err()
}
