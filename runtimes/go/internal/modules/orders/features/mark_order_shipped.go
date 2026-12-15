package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
	shpcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/contracts"
)

type MarkOrderShippedCommand struct {
	OrderID      uuid.UUID
	Carrier      string
	TrackingCode string
}

type MarkOrderShippedHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewMarkOrderShippedHandler(db *database.DB, clock common.Clock) *MarkOrderShippedHandler {
	return &MarkOrderShippedHandler{db: db, clock: clock}
}

func (h *MarkOrderShippedHandler) Handle(ctx context.Context, cmd MarkOrderShippedCommand) error {
	order, err := h.db.GetOrder(ctx, cmd.OrderID)
	if err != nil || order == nil {
		return err
	}
	order.MarkShipped(cmd.Carrier, cmd.TrackingCode, h.clock.NowUTC())
	return h.db.SaveOrder(ctx, order)
}

type ShipmentDispatchedIntegrationEventHandler struct {
	handler *MarkOrderShippedHandler
}

func NewShipmentDispatchedIntegrationEventHandler(handler *MarkOrderShippedHandler) *ShipmentDispatchedIntegrationEventHandler {
	return &ShipmentDispatchedIntegrationEventHandler{handler: handler}
}

func (h *ShipmentDispatchedIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt shpcontracts.ShipmentDispatchedIntegrationEvent) error {
	return h.handler.Handle(ctx, MarkOrderShippedCommand{OrderID: evt.OrderID, Carrier: evt.Carrier, TrackingCode: evt.TrackingCode})
}
