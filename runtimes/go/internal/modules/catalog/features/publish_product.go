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

type PublishProductCommand struct {
	ProductID uuid.UUID
}

type PublishProductHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewPublishProductHandler(db *database.DB, clock common.Clock) *PublishProductHandler {
	return &PublishProductHandler{db: db, clock: clock}
}

func (h *PublishProductHandler) Handle(ctx context.Context, cmd PublishProductCommand) (domain.Result[struct{}], error) {
	if cmd.ProductID == uuid.Nil {
		return domain.FailureUnit(domain.NewValidation(
			domain.NewValidationFieldError("ProductId.NotEmpty", "ProductId is required."),
		)), nil
	}
	return h.db.ChangeProduct(ctx, cmd.ProductID, func(prod *catdomain.Product) domain.Result[struct{}] {
		return prod.Publish(h.clock.NowUTC())
	})
}

type ProductPublishedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewProductPublishedDomainEventHandler(eventBus eventbus.Bus) *ProductPublishedDomainEventHandler {
	return &ProductPublishedDomainEventHandler{eventBus: eventBus}
}

func (h *ProductPublishedDomainEventHandler) Handle(ctx context.Context, evt catdomain.ProductPublishedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ProductPublishedIntegrationEvent{
		ID:            evt.ID,
		OccurredAtUTC: evt.OccurredAtUTC,
		ProductID:     evt.ProductID,
		SKU:           evt.SKU,
		Name:          evt.Name,
		UnitPrice:     evt.UnitPrice,
		Currency:      evt.Currency,
	})
}

func PublishProductEndpoint(h *PublishProductHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), PublishProductCommand{ProductID: id})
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
