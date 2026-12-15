package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
)

type CancelShipmentByOrderCommand struct {
	OrderID uuid.UUID
}

type CancelShipmentByOrderHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewCancelShipmentByOrderHandler(db *database.DB, clock common.Clock) *CancelShipmentByOrderHandler {
	return &CancelShipmentByOrderHandler{db: db, clock: clock}
}

func (h *CancelShipmentByOrderHandler) Handle(ctx context.Context, cmd CancelShipmentByOrderCommand) error {
	sh, err := h.db.GetShipmentByOrder(ctx, cmd.OrderID)
	if err != nil || sh == nil {
		return err
	}
	if res := sh.CancelBeforeDispatch(h.clock.NowUTC()); res.IsFailure() {
		// Already dispatched or delivered: keep the warehouse record as it is.
		return nil
	}
	return h.db.SaveShipment(ctx, sh)
}

// OrderCancelledIntegrationEventHandler records the cancellation and cancels any shipment not yet dispatched.
type OrderCancelledIntegrationEventHandler struct {
	handler *CancelShipmentByOrderHandler
}

func NewOrderCancelledIntegrationEventHandler(handler *CancelShipmentByOrderHandler) *OrderCancelledIntegrationEventHandler {
	return &OrderCancelledIntegrationEventHandler{handler: handler}
}

func (h *OrderCancelledIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt ordcontracts.OrderCancelledIntegrationEvent) error {
	if err := database.LockOrder(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	if err := database.RecordCancellation(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	return h.handler.Handle(ctx, CancelShipmentByOrderCommand{OrderID: evt.OrderID})
}
