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
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

type GetProductByIDQuery struct {
	ProductID uuid.UUID
}

type ProductResponse struct {
	ID           string       `json:"id"`
	CategoryID   string       `json:"categoryId"`
	CategoryName string       `json:"categoryName"`
	SKU          string       `json:"sku"`
	Name         string       `json:"name"`
	Description  string       `json:"description"`
	UnitPrice    domain.Money `json:"unitPrice"`
	Currency     string       `json:"currency"`
	WeightGrams  int          `json:"weightGrams"`
	Status       string       `json:"status"`
	CreatedAtUTC string       `json:"createdAtUtc"`
	UpdatedAtUTC string       `json:"updatedAtUtc"`
}

type GetProductByIDHandler struct {
	pool *pgxpool.Pool
}

func NewGetProductByIDHandler(pool *pgxpool.Pool) *GetProductByIDHandler {
	return &GetProductByIDHandler{pool: pool}
}

func (h *GetProductByIDHandler) Handle(ctx context.Context, query GetProductByIDQuery) (domain.Result[ProductResponse], error) {
	resp, err := queryProductByID(ctx, h.pool, query.ProductID)
	if err != nil {
		return domain.Result[ProductResponse]{}, err
	}
	if resp == nil {
		return domain.Failure[ProductResponse](catdomain.ErrProductNotFound(query.ProductID)), nil
	}
	return domain.Success(*resp), nil
}

func GetProductByIDEndpoint(h *GetProductByIDHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), GetProductByIDQuery{ProductID: id})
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

func queryProductByID(ctx context.Context, pool *pgxpool.Pool, id uuid.UUID) (*ProductResponse, error) {
	const sql = `
		SELECT p.id, p.category_id, c.name, p.sku, p.name, p.description, p.unit_price,
		       p.currency, p.weight_grams, 
		       p.status, p.created_at_utc, p.updated_at_utc
		FROM catalog.products p
		JOIN catalog.categories c ON c.id = p.category_id
		WHERE p.id = $1`

	var pid, cid uuid.UUID
	var r ProductResponse
	var createdAt, updatedAt time.Time
	err := pool.QueryRow(ctx, sql, id).Scan(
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
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	r.ID = pid.String()
	r.CategoryID = cid.String()
	r.UnitPrice = domain.RoundMoney(r.UnitPrice)
	r.CreatedAtUTC = domain.FormatUTC(createdAt)
	r.UpdatedAtUTC = domain.FormatUTC(updatedAt)
	return &r, nil
}
