package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

type ProvisionStockItemCommand struct {
	ProductID      uuid.UUID
	SKU            string
	ProductName    string
	IsDiscontinued bool
}

type ProvisionStockItemHandler struct {
	db           *database.DB
	clock        common.Clock
	openingStock *DemoOpeningStock
}

func NewProvisionStockItemHandler(db *database.DB, clock common.Clock, openingStock *DemoOpeningStock) *ProvisionStockItemHandler {
	return &ProvisionStockItemHandler{db: db, clock: clock, openingStock: openingStock}
}

func (h *ProvisionStockItemHandler) Handle(ctx context.Context, cmd ProvisionStockItemCommand) error {
	existing, err := h.db.GetStockItem(ctx, cmd.ProductID)
	if err != nil {
		return err
	}
	if existing != nil {
		return nil
	}
	quantity, reorderThreshold := h.openingStock.For(cmd.SKU)
	now := h.clock.NowUTC()
	item, mv := invdomain.ProvisionStockItem(cmd.ProductID, cmd.SKU, cmd.ProductName, quantity, reorderThreshold, now)
	if cmd.IsDiscontinued {
		item.MarkDiscontinued(now)
	}
	return h.db.InsertProvisionedStock(ctx, item, mv)
}

type ProductPublishedIntegrationEventHandler struct {
	handler *ProvisionStockItemHandler
}

func NewProductPublishedIntegrationEventHandler(handler *ProvisionStockItemHandler) *ProductPublishedIntegrationEventHandler {
	return &ProductPublishedIntegrationEventHandler{handler: handler}
}

func (h *ProductPublishedIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt catcontracts.ProductPublishedIntegrationEvent) error {
	if err := database.LockProduct(ctx, tx, evt.ProductID); err != nil {
		return err
	}
	// product-discontinued may have been handled before this event: the stock item is then provisioned discontinued.
	discontinued, err := database.WasProductDiscontinued(ctx, tx, evt.ProductID)
	if err != nil {
		return err
	}
	return h.handler.Handle(ctx, ProvisionStockItemCommand{
		ProductID:      evt.ProductID,
		SKU:            evt.SKU,
		ProductName:    evt.Name,
		IsDiscontinued: discontinued,
	})
}
