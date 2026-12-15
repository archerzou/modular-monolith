package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
)

type MarkStockDiscontinuedCommand struct {
	ProductID uuid.UUID
}

type MarkStockDiscontinuedHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewMarkStockDiscontinuedHandler(db *database.DB, clock common.Clock) *MarkStockDiscontinuedHandler {
	return &MarkStockDiscontinuedHandler{db: db, clock: clock}
}

func (h *MarkStockDiscontinuedHandler) Handle(ctx context.Context, cmd MarkStockDiscontinuedCommand) error {
	return h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		locked, err := h.db.GetStockItemsForUpdate(txCtx, []uuid.UUID{cmd.ProductID})
		if err != nil {
			return err
		}
		item := locked[cmd.ProductID]
		if item == nil {
			return nil
		}
		item.MarkDiscontinued(h.clock.NowUTC())
		return h.db.SaveStockMutation(txCtx, item, nil)
	})
}

type ProductDiscontinuedIntegrationEventHandler struct {
	handler *MarkStockDiscontinuedHandler
}

func NewProductDiscontinuedIntegrationEventHandler(handler *MarkStockDiscontinuedHandler) *ProductDiscontinuedIntegrationEventHandler {
	return &ProductDiscontinuedIntegrationEventHandler{handler: handler}
}

func (h *ProductDiscontinuedIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt catcontracts.ProductDiscontinuedIntegrationEvent) error {
	if err := database.LockProduct(ctx, tx, evt.ProductID); err != nil {
		return err
	}
	// Recorded even when there is no stock item yet: product-published may be handled after this event.
	if err := database.RecordDiscontinuation(ctx, tx, evt.ProductID); err != nil {
		return err
	}
	return h.handler.Handle(ctx, MarkStockDiscontinuedCommand{ProductID: evt.ProductID})
}
