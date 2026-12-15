package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
)

type ReleaseOrderStockCommand struct {
	OrderID     uuid.UUID
	OrderNumber string
}

type ReleaseOrderStockHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewReleaseOrderStockHandler(db *database.DB, clock common.Clock) *ReleaseOrderStockHandler {
	return &ReleaseOrderStockHandler{db: db, clock: clock}
}

func (h *ReleaseOrderStockHandler) Handle(ctx context.Context, cmd ReleaseOrderStockCommand) error {
	return h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		reservation, err := h.db.GetReservation(txCtx, cmd.OrderID)
		if err != nil {
			return err
		}
		if reservation == nil || reservation.Status != invdomain.ReservationStatusReserved {
			return nil
		}

		rawIDs := make([]uuid.UUID, 0, len(reservation.Lines))
		for _, l := range reservation.Lines {
			rawIDs = append(rawIDs, l.ProductID)
		}
		locked, err := h.db.GetStockItemsForUpdate(txCtx, rawIDs)
		if err != nil {
			return err
		}

		now := h.clock.NowUTC()
		if !reservation.MarkReleased(now) {
			return nil
		}

		var mutated []*invdomain.StockItem
		var movements []invdomain.StockMovement
		for _, line := range reservation.Lines {
			if stockItem, ok := locked[line.ProductID]; ok && stockItem != nil {
				mv := stockItem.ReleaseReservation(line.Quantity, cmd.OrderNumber, now)
				mutated = append(mutated, stockItem)
				movements = append(movements, mv)
			}
		}

		return h.db.SaveReservationBatch(txCtx, mutated, movements, reservation, false)
	})
}

type OrderCancelledIntegrationEventHandler struct {
	handler *ReleaseOrderStockHandler
}

func NewOrderCancelledIntegrationEventHandler(handler *ReleaseOrderStockHandler) *OrderCancelledIntegrationEventHandler {
	return &OrderCancelledIntegrationEventHandler{handler: handler}
}

func (h *OrderCancelledIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt ordcontracts.OrderCancelledIntegrationEvent) error {
	if err := database.LockOrder(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	if err := database.RecordCancellation(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	return h.handler.Handle(ctx, ReleaseOrderStockCommand{
		OrderID:     evt.OrderID,
		OrderNumber: evt.OrderNumber,
	})
}
