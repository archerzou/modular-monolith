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

type ConfirmShipmentDeliveryCommand struct {
	ShipmentID uuid.UUID
}

type ConfirmShipmentDeliveryHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewConfirmShipmentDeliveryHandler(db *database.DB, clock common.Clock) *ConfirmShipmentDeliveryHandler {
	return &ConfirmShipmentDeliveryHandler{db: db, clock: clock}
}

func (h *ConfirmShipmentDeliveryHandler) Handle(ctx context.Context, cmd ConfirmShipmentDeliveryCommand) (domain.Result[struct{}], error) {
	if cmd.ShipmentID == uuid.Nil {
		return domain.FailureUnit(domain.NewValidation(
			domain.NewValidationFieldError("ShipmentId.NotEmpty", "ShipmentId is required."),
		)), nil
	}
	return h.db.ChangeShipment(ctx, cmd.ShipmentID, func(sh *shpdomain.Shipment) domain.Result[struct{}] {
		return sh.ConfirmDelivery(h.clock.NowUTC())
	})
}

// ConfirmShipmentDeliveryEndpoint handles POST /api/shipments/{id}/deliver.
func ConfirmShipmentDeliveryEndpoint(h *ConfirmShipmentDeliveryHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), ConfirmShipmentDeliveryCommand{ShipmentID: id})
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

// ShipmentDeliveredDomainEventHandler publishes the delivery to other modules.
type ShipmentDeliveredDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewShipmentDeliveredDomainEventHandler(eventBus eventbus.Bus) *ShipmentDeliveredDomainEventHandler {
	return &ShipmentDeliveredDomainEventHandler{eventBus: eventBus}
}

func (h *ShipmentDeliveredDomainEventHandler) Handle(ctx context.Context, evt shpdomain.ShipmentDeliveredDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ShipmentDeliveredIntegrationEvent{
		ID:             evt.ID,
		OccurredAtUTC:  evt.OccurredAtUTC,
		ShipmentID:     evt.ShipmentID,
		ShipmentNumber: evt.ShipmentNumber,
		OrderID:        evt.OrderID,
		DeliveredAtUTC: evt.DeliveredAtUTC,
	})
}
