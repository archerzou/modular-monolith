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

type DiscontinueProductCommand struct {
	ProductID uuid.UUID
}

type DiscontinueProductHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewDiscontinueProductHandler(db *database.DB, clock common.Clock) *DiscontinueProductHandler {
	return &DiscontinueProductHandler{db: db, clock: clock}
}

func (h *DiscontinueProductHandler) Handle(ctx context.Context, cmd DiscontinueProductCommand) (domain.Result[struct{}], error) {
	if cmd.ProductID == uuid.Nil {
		return domain.FailureUnit(domain.NewValidation(
			domain.NewValidationFieldError("ProductId.NotEmpty", "ProductId is required."),
		)), nil
	}
	return h.db.ChangeProduct(ctx, cmd.ProductID, func(prod *catdomain.Product) domain.Result[struct{}] {
		return prod.Discontinue(h.clock.NowUTC())
	})
}

type ProductDiscontinuedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewProductDiscontinuedDomainEventHandler(eventBus eventbus.Bus) *ProductDiscontinuedDomainEventHandler {
	return &ProductDiscontinuedDomainEventHandler{eventBus: eventBus}
}

func (h *ProductDiscontinuedDomainEventHandler) Handle(ctx context.Context, evt catdomain.ProductDiscontinuedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ProductDiscontinuedIntegrationEvent{
		ID:            evt.ID,
		OccurredAtUTC: evt.OccurredAtUTC,
		ProductID:     evt.ProductID,
		SKU:           evt.SKU,
	})
}

func DiscontinueProductEndpoint(h *DiscontinueProductHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), DiscontinueProductCommand{ProductID: id})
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
