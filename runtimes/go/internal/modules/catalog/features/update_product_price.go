package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/database"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

type UpdateProductPriceCommand struct {
	ProductID uuid.UUID
	UnitPrice domain.Money
}

type UpdateProductPriceHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewUpdateProductPriceHandler(db *database.DB, clock common.Clock) *UpdateProductPriceHandler {
	return &UpdateProductPriceHandler{db: db, clock: clock}
}

func (h *UpdateProductPriceHandler) Handle(ctx context.Context, cmd UpdateProductPriceCommand) (domain.Result[struct{}], error) {
	v := domain.NewValidator()
	v.NotEmptyUUID("ProductId", cmd.ProductID)
	v.GreaterThanZeroMoney("UnitPrice", domain.RoundMoney(cmd.UnitPrice))
	if verr, failed := v.Err(); failed {
		return domain.FailureUnit(verr), nil
	}

	return h.db.ChangeProduct(ctx, cmd.ProductID, func(prod *catdomain.Product) domain.Result[struct{}] {
		return prod.UpdatePrice(cmd.UnitPrice, h.clock.NowUTC())
	})
}

type ProductPriceUpdatedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewProductPriceUpdatedDomainEventHandler(eventBus eventbus.Bus) *ProductPriceUpdatedDomainEventHandler {
	return &ProductPriceUpdatedDomainEventHandler{eventBus: eventBus}
}

func (h *ProductPriceUpdatedDomainEventHandler) Handle(ctx context.Context, evt catdomain.ProductPriceUpdatedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ProductPriceUpdatedIntegrationEvent{
		ID:                evt.ID,
		OccurredAtUTC:     evt.OccurredAtUTC,
		ProductID:         evt.ProductID,
		SKU:               evt.SKU,
		PreviousUnitPrice: evt.PreviousUnitPrice,
		NewUnitPrice:      evt.NewUnitPrice,
		Currency:          evt.Currency,
	})
}

type updateProductPriceRequest struct {
	UnitPrice domain.Money `json:"unitPrice"`
}

func UpdateProductPriceEndpoint(h *UpdateProductPriceHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		var req updateProductPriceRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		res, err := h.Handle(r.Context(), UpdateProductPriceCommand{ProductID: id, UnitPrice: req.UnitPrice})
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
