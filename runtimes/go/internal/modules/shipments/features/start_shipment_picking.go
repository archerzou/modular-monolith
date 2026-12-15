package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

type StartShipmentPickingCommand struct {
	ShipmentID uuid.UUID
}

type StartShipmentPickingHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewStartShipmentPickingHandler(db *database.DB, clock common.Clock) *StartShipmentPickingHandler {
	return &StartShipmentPickingHandler{db: db, clock: clock}
}

func (h *StartShipmentPickingHandler) Handle(ctx context.Context, cmd StartShipmentPickingCommand) (domain.Result[struct{}], error) {
	if cmd.ShipmentID == uuid.Nil {
		return domain.FailureUnit(domain.NewValidation(
			domain.NewValidationFieldError("ShipmentId.NotEmpty", "ShipmentId is required."),
		)), nil
	}
	return h.db.ChangeShipment(ctx, cmd.ShipmentID, func(sh *shpdomain.Shipment) domain.Result[struct{}] {
		return sh.StartPicking(h.clock.NowUTC())
	})
}

// StartShipmentPickingEndpoint handles POST /api/shipments/{id}/start-picking.
func StartShipmentPickingEndpoint(h *StartShipmentPickingHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), StartShipmentPickingCommand{ShipmentID: id})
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

// ShipmentFulfilmentStartedDomainEventHandler tells other modules the warehouse has started on a shipment.
type ShipmentFulfilmentStartedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewShipmentFulfilmentStartedDomainEventHandler(eventBus eventbus.Bus) *ShipmentFulfilmentStartedDomainEventHandler {
	return &ShipmentFulfilmentStartedDomainEventHandler{eventBus: eventBus}
}

func (h *ShipmentFulfilmentStartedDomainEventHandler) Handle(ctx context.Context, evt shpdomain.ShipmentFulfilmentStartedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ShipmentFulfilmentStartedIntegrationEvent{
		ID:             evt.ID,
		OccurredAtUTC:  evt.OccurredAtUTC,
		ShipmentID:     evt.ShipmentID,
		ShipmentNumber: evt.ShipmentNumber,
		OrderID:        evt.OrderID,
	})
}
