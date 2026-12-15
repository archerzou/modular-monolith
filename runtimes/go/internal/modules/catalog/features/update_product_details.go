package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/database"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

type UpdateProductDetailsCommand struct {
	ProductID   uuid.UUID
	Name        string
	Description string
	WeightGrams int
}

type UpdateProductDetailsHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewUpdateProductDetailsHandler(db *database.DB, clock common.Clock) *UpdateProductDetailsHandler {
	return &UpdateProductDetailsHandler{db: db, clock: clock}
}

func (h *UpdateProductDetailsHandler) Handle(ctx context.Context, cmd UpdateProductDetailsCommand) (domain.Result[struct{}], error) {
	v := domain.NewValidator()
	v.NotEmptyUUID("ProductId", cmd.ProductID)
	v.NotEmpty("Name", cmd.Name).MaxLength("Name", cmd.Name, 200)
	v.MaxLength("Description", cmd.Description, 2000)
	v.GreaterThan("WeightGrams", float64(cmd.WeightGrams), 0)
	if verr, failed := v.Err(); failed {
		return domain.FailureUnit(verr), nil
	}

	return h.db.ChangeProduct(ctx, cmd.ProductID, func(prod *catdomain.Product) domain.Result[struct{}] {
		return prod.UpdateDetails(cmd.Name, cmd.Description, cmd.WeightGrams, h.clock.NowUTC())
	})
}

type updateProductDetailsRequest struct {
	Name        string  `json:"name"`
	Description *string `json:"description"`
	WeightGrams int     `json:"weightGrams"`
}

func UpdateProductDetailsEndpoint(h *UpdateProductDetailsHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		var req updateProductDetailsRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		desc := ""
		if req.Description != nil {
			desc = *req.Description
		}
		res, err := h.Handle(r.Context(), UpdateProductDetailsCommand{
			ProductID:   id,
			Name:        req.Name,
			Description: desc,
			WeightGrams: req.WeightGrams,
		})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}
