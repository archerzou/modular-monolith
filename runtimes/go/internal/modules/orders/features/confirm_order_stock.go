package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	invcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
)

type ConfirmOrderStockCommand struct {
	OrderID uuid.UUID
}

type ConfirmOrderStockHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewConfirmOrderStockHandler(db *database.DB, clock common.Clock) *ConfirmOrderStockHandler {
	return &ConfirmOrderStockHandler{db: db, clock: clock}
}

func (h *ConfirmOrderStockHandler) Handle(ctx context.Context, cmd ConfirmOrderStockCommand) error {
	order, err := h.db.GetOrder(ctx, cmd.OrderID)
	if err != nil || order == nil {
		return err
	}
	order.ConfirmStock(h.clock.NowUTC())
	return h.db.SaveOrder(ctx, order)
}

type OrderStockReservedIntegrationEventHandler struct {
	handler *ConfirmOrderStockHandler
}

func NewOrderStockReservedIntegrationEventHandler(handler *ConfirmOrderStockHandler) *OrderStockReservedIntegrationEventHandler {
	return &OrderStockReservedIntegrationEventHandler{handler: handler}
}

func (h *OrderStockReservedIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt invcontracts.OrderStockReservedIntegrationEvent) error {
	return h.handler.Handle(ctx, ConfirmOrderStockCommand{OrderID: evt.OrderID})
}
