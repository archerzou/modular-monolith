package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	invcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
)

type RejectOrderStockCommand struct {
	OrderID uuid.UUID
	Reason  string
}

type RejectOrderStockHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewRejectOrderStockHandler(db *database.DB, clock common.Clock) *RejectOrderStockHandler {
	return &RejectOrderStockHandler{db: db, clock: clock}
}

func (h *RejectOrderStockHandler) Handle(ctx context.Context, cmd RejectOrderStockCommand) error {
	order, err := h.db.GetOrder(ctx, cmd.OrderID)
	if err != nil || order == nil {
		return err
	}
	order.RejectNoStock(cmd.Reason, h.clock.NowUTC())
	return h.db.SaveOrder(ctx, order)
}

type OrderStockRejectedIntegrationEventHandler struct {
	handler *RejectOrderStockHandler
}

func NewOrderStockRejectedIntegrationEventHandler(handler *RejectOrderStockHandler) *OrderStockRejectedIntegrationEventHandler {
	return &OrderStockRejectedIntegrationEventHandler{handler: handler}
}

func (h *OrderStockRejectedIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt invcontracts.OrderStockRejectedIntegrationEvent) error {
	return h.handler.Handle(ctx, RejectOrderStockCommand{OrderID: evt.OrderID, Reason: evt.Reason})
}
