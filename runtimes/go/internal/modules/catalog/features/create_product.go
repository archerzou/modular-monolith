package features

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/database"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

type CreateProductCommand struct {
	CategoryID         uuid.UUID
	SKU                string
	Name               string
	Description        string
	UnitPrice          domain.Money
	Currency           string
	WeightGrams        int
	PublishImmediately bool
}

type CreateProductHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewCreateProductHandler(db *database.DB, clock common.Clock) *CreateProductHandler {
	return &CreateProductHandler{db: db, clock: clock}
}

func (h *CreateProductHandler) Handle(ctx context.Context, cmd CreateProductCommand) (domain.Result[uuid.UUID], error) {
	v := domain.NewValidator()
	v.NotEmptyUUID("CategoryId", cmd.CategoryID)
	v.NotEmpty("Sku", cmd.SKU).MaxLength("Sku", cmd.SKU, 40).Format("Sku", slugAndSKURegex.MatchString(cmd.SKU))
	v.NotEmpty("Name", cmd.Name).MaxLength("Name", cmd.Name, 200)
	v.MaxLength("Description", cmd.Description, 2000)
	v.GreaterThanZeroMoney("UnitPrice", domain.RoundMoney(cmd.UnitPrice))
	v.NotEmpty("Currency", cmd.Currency).Length("Currency", cmd.Currency, 3)
	v.GreaterThan("WeightGrams", float64(cmd.WeightGrams), 0)
	if verr, failed := v.Err(); failed {
		return domain.Failure[uuid.UUID](verr), nil
	}

	cat, err := h.db.GetCategoryByID(ctx, cmd.CategoryID)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if cat == nil {
		return domain.Failure[uuid.UUID](catdomain.ErrCategoryNotFound(cmd.CategoryID)), nil
	}

	normSKU := strings.ToUpper(strings.TrimSpace(cmd.SKU))
	dup, err := h.db.ProductExistsBySKU(ctx, normSKU)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if dup {
		return domain.Failure[uuid.UUID](catdomain.ErrDuplicateSKU(normSKU)), nil
	}

	now := h.clock.NowUTC()
	draftRes := catdomain.CreateDraftProduct(
		cmd.CategoryID,
		normSKU,
		cmd.Name,
		cmd.Description,
		cmd.UnitPrice,
		strings.TrimSpace(cmd.Currency),
		cmd.WeightGrams,
		now,
	)
	if draftRes.IsFailure() {
		return domain.Failure[uuid.UUID](draftRes.Error()), nil
	}
	prod := draftRes.Value()

	if cmd.PublishImmediately {
		pubRes := prod.Publish(now)
		if pubRes.IsFailure() {
			return domain.Failure[uuid.UUID](pubRes.Error()), nil
		}
	}

	if err := h.db.InsertProduct(ctx, prod); err != nil {
		// A concurrent create of the same SKU passed the check above and committed first.
		if database.IsDuplicateSKU(err) {
			return domain.Failure[uuid.UUID](catdomain.ErrDuplicateSKU(normSKU)), nil
		}
		return domain.Result[uuid.UUID]{}, err
	}
	return domain.Success(prod.ID), nil
}

type createProductRequest struct {
	CategoryID         uuid.UUID    `json:"categoryId"`
	SKU                string       `json:"sku"`
	Name               string       `json:"name"`
	Description        *string      `json:"description"`
	UnitPrice          domain.Money `json:"unitPrice"`
	Currency           *string      `json:"currency"`
	WeightGrams        int          `json:"weightGrams"`
	PublishImmediately *bool        `json:"publishImmediately"`
}

func CreateProductEndpoint(h *CreateProductHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req createProductRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}

		desc := ""
		if req.Description != nil {
			desc = *req.Description
		}
		currency := "USD"
		if req.Currency != nil {
			currency = *req.Currency
		}
		publishImmediately := true
		if req.PublishImmediately != nil {
			publishImmediately = *req.PublishImmediately
		}

		res, err := h.Handle(r.Context(), CreateProductCommand{
			CategoryID:         req.CategoryID,
			SKU:                req.SKU,
			Name:               req.Name,
			Description:        desc,
			UnitPrice:          req.UnitPrice,
			Currency:           currency,
			WeightGrams:        req.WeightGrams,
			PublishImmediately: publishImmediately,
		})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}

		idStr := res.Value().String()
		w.Header().Set("Location", "/api/catalog/products/"+idStr)
		web.WriteJSON(w, http.StatusCreated, map[string]string{"productId": idStr})
	}
}
