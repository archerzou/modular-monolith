package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
	shpcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/contracts"
)

type CommitDispatchedStockCommand struct {
	OrderID        uuid.UUID
	ShipmentNumber string
}

type CommitDispatchedStockHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewCommitDispatchedStockHandler(db *database.DB, clock common.Clock) *CommitDispatchedStockHandler {
	return &CommitDispatchedStockHandler{db: db, clock: clock}
}

func (h *CommitDispatchedStockHandler) Handle(ctx context.Context, cmd CommitDispatchedStockCommand) error {
	return h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		// Same per-order lock as reserve and release, so a cancellation and a dispatch never interleave.
		if tx, _, ok := common.AmbientTx(txCtx); ok {
			if err := database.LockOrder(txCtx, tx, cmd.OrderID); err != nil {
				return err
			}
		}
		reservation, err := h.db.GetReservation(txCtx, cmd.OrderID)
		if err != nil {
			return err
		}
		if reservation == nil ||
			(reservation.Status != invdomain.ReservationStatusReserved && reservation.Status != invdomain.ReservationStatusReleased) {
			return nil
		}
		wasReleased := reservation.Status == invdomain.ReservationStatusReleased

		rawIDs := make([]uuid.UUID, 0, len(reservation.Lines))
		for _, l := range reservation.Lines {
			rawIDs = append(rawIDs, l.ProductID)
		}
		locked, err := h.db.GetStockItemsForUpdate(txCtx, rawIDs)
		if err != nil {
			return err
		}

		now := h.clock.NowUTC()
		if !reservation.MarkCommitted(now) {
			return nil
		}

		var mutated []*invdomain.StockItem
		var movements []invdomain.StockMovement
		for _, line := range reservation.Lines {
			if stockItem, ok := locked[line.ProductID]; ok && stockItem != nil {
				var mv invdomain.StockMovement
				if wasReleased {
					mv = stockItem.DispatchReleased(line.Quantity, cmd.ShipmentNumber, now)
				} else {
					mv = stockItem.CommitDispatch(line.Quantity, cmd.ShipmentNumber, now)
				}
				mutated = append(mutated, stockItem)
				movements = append(movements, mv)
			}
		}

		return h.db.SaveReservationBatch(txCtx, mutated, movements, reservation, false)
	})
}

type ShipmentDispatchedIntegrationEventHandler struct {
	handler *CommitDispatchedStockHandler
}

func NewShipmentDispatchedIntegrationEventHandler(handler *CommitDispatchedStockHandler) *ShipmentDispatchedIntegrationEventHandler {
	return &ShipmentDispatchedIntegrationEventHandler{handler: handler}
}

func (h *ShipmentDispatchedIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt shpcontracts.ShipmentDispatchedIntegrationEvent) error {
	return h.handler.Handle(ctx, CommitDispatchedStockCommand{
		OrderID:        evt.OrderID,
		ShipmentNumber: evt.ShipmentNumber,
	})
}
