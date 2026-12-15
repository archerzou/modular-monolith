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

type DispatchShipmentCommand struct {
	ShipmentID   uuid.UUID
	Carrier      string
	TrackingCode *string
}

type DispatchShipmentHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewDispatchShipmentHandler(db *database.DB, clock common.Clock) *DispatchShipmentHandler {
	return &DispatchShipmentHandler{db: db, clock: clock}
}

func (h *DispatchShipmentHandler) Handle(ctx context.Context, cmd DispatchShipmentCommand) (domain.Result[struct{}], error) {
	if verr, failed := validateDispatchShipment(cmd); failed {
		return domain.FailureUnit(verr), nil
	}
	return h.db.ChangeShipment(ctx, cmd.ShipmentID, func(sh *shpdomain.Shipment) domain.Result[struct{}] {
		return sh.Dispatch(cmd.Carrier, cmd.TrackingCode, h.clock.NowUTC())
	})
}

func validateDispatchShipment(cmd DispatchShipmentCommand) (domain.Error, bool) {
	v := domain.NewValidator()
	v.NotEmptyUUID("ShipmentId", cmd.ShipmentID)
	v.NotEmpty("Carrier", cmd.Carrier).MaxLength("Carrier", cmd.Carrier, 80)
	if cmd.TrackingCode != nil {
		v.MaxLength("TrackingCode", *cmd.TrackingCode, 80)
	}
	return v.Err()
}

type dispatchShipmentRequest struct {
	Carrier      string  `json:"carrier"`
	TrackingCode *string `json:"trackingCode"`
}

// DispatchShipmentEndpoint handles POST /api/shipments/{id}/dispatch.
func DispatchShipmentEndpoint(h *DispatchShipmentHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		var req dispatchShipmentRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		res, err := h.Handle(r.Context(), DispatchShipmentCommand{ShipmentID: id, Carrier: req.Carrier, TrackingCode: req.TrackingCode})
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

// ShipmentDispatchedDomainEventHandler publishes the dispatch to other modules.
type ShipmentDispatchedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewShipmentDispatchedDomainEventHandler(eventBus eventbus.Bus) *ShipmentDispatchedDomainEventHandler {
	return &ShipmentDispatchedDomainEventHandler{eventBus: eventBus}
}

func (h *ShipmentDispatchedDomainEventHandler) Handle(ctx context.Context, evt shpdomain.ShipmentDispatchedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.ShipmentDispatchedIntegrationEvent{
		ID:             evt.ID,
		OccurredAtUTC:  evt.OccurredAtUTC,
		ShipmentID:     evt.ShipmentID,
		ShipmentNumber: evt.ShipmentNumber,
		OrderID:        evt.OrderID,
		Carrier:        evt.Carrier,
		TrackingCode:   evt.TrackingCode,
	})
}
