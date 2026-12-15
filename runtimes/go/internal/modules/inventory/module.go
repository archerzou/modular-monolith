// Package inventory is the Inventory module: warehouse stock, purchase orders and order reservations.
package inventory

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/inbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/features"
)

const SchemaName = database.SchemaName

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return database.Migrate(ctx, pool)
}

// Module holds the inventory use case handlers and the outbox processor.
type Module struct {
	Outbox *outbox.Processor

	openingStock *features.DemoOpeningStock

	getPurchaseOrders    *features.GetPurchaseOrdersHandler
	openPurchaseOrder    *features.OpenPurchaseOrderHandler
	receivePurchaseOrder *features.ReceivePurchaseOrderHandler
	cancelPurchaseOrder  *features.CancelPurchaseOrderHandler
	getStockItems        *features.GetStockItemsHandler
	getStockByProduct    *features.GetStockByProductHandler
	restockItem          *features.RestockItemHandler
	adjustStock          *features.AdjustStockHandler
	getStockMovements    *features.GetStockMovementsHandler
}

// New wires the inventory handlers, subscribes its integration event handlers and builds its outbox processor.
func New(
	pool *pgxpool.Pool,
	clock common.Clock,
	eventBus eventbus.Bus,
	subs *eventbus.Subscriptions,
	tracer *common.Telemetry,
	outboxOpts outbox.Options,
) *Module {
	signal := outbox.NewSignal()
	db := database.NewDB(pool, signal)
	openingStock := &features.DemoOpeningStock{}

	inbox.Subscribe(subs, pool, database.SchemaName,
		"inventory.product-published", "ProductPublishedIntegrationEventHandler",
		features.NewProductPublishedIntegrationEventHandler(features.NewProvisionStockItemHandler(db, clock, openingStock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"inventory.product-discontinued", "ProductDiscontinuedIntegrationEventHandler",
		features.NewProductDiscontinuedIntegrationEventHandler(features.NewMarkStockDiscontinuedHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"inventory.order-placed", "OrderPlacedIntegrationEventHandler",
		features.NewOrderPlacedIntegrationEventHandler(features.NewReserveOrderStockHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"inventory.order-cancelled", "OrderCancelledIntegrationEventHandler",
		features.NewOrderCancelledIntegrationEventHandler(features.NewReleaseOrderStockHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"inventory.shipment-dispatched", "ShipmentDispatchedIntegrationEventHandler",
		features.NewShipmentDispatchedIntegrationEventHandler(features.NewCommitDispatchedStockHandler(db, clock)).Handle)

	domainEventHandlers := map[string][]outbox.Handler{
		invdomain.EventTypeOrderStockReserved: {
			outbox.On("OrderStockReservedDomainEventHandler", features.NewOrderStockReservedDomainEventHandler(eventBus).Handle),
		},
		invdomain.EventTypeOrderStockRejected: {
			outbox.On("OrderStockRejectedDomainEventHandler", features.NewOrderStockRejectedDomainEventHandler(eventBus).Handle),
		},
		invdomain.EventTypeLowStockDetected: {
			outbox.On("LowStockDetectedDomainEventHandler", features.NewLowStockDetectedDomainEventHandler(eventBus).Handle),
		},
	}

	return &Module{
		openingStock:         openingStock,
		Outbox:               outbox.NewProcessor("Inventory", database.SchemaName, pool, signal, domainEventHandlers, tracer, outboxOpts),
		getPurchaseOrders:    features.NewGetPurchaseOrdersHandler(pool),
		openPurchaseOrder:    features.NewOpenPurchaseOrderHandler(db, clock),
		receivePurchaseOrder: features.NewReceivePurchaseOrderHandler(db, clock),
		cancelPurchaseOrder:  features.NewCancelPurchaseOrderHandler(db, clock),
		getStockItems:        features.NewGetStockItemsHandler(pool),
		getStockByProduct:    features.NewGetStockByProductHandler(pool),
		restockItem:          features.NewRestockItemHandler(db, clock),
		adjustStock:          features.NewAdjustStockHandler(db, clock),
		getStockMovements:    features.NewGetStockMovementsHandler(pool),
	}
}

// EnableDemoOpeningStock gives the demo catalog its opening warehouse count when it is published.
func (m *Module) EnableDemoOpeningStock() { m.openingStock.Enable() }

// MapEndpoints registers the inventory HTTP endpoints.
func (m *Module) MapEndpoints(mux *web.Router, guard *auth.Guard) {
	mux.Handle("GET /api/inventory/purchase-orders", guard.RequirePermission(features.PermInventoryModify, features.GetPurchaseOrdersEndpoint(m.getPurchaseOrders)))
	mux.Handle("POST /api/inventory/purchase-orders", guard.RequirePermission(features.PermInventoryModify, features.OpenPurchaseOrderEndpoint(m.openPurchaseOrder)))
	mux.Handle("POST /api/inventory/purchase-orders/{id}/receive", guard.RequirePermission(features.PermInventoryModify, features.ReceivePurchaseOrderEndpoint(m.receivePurchaseOrder)))
	mux.Handle("POST /api/inventory/purchase-orders/{id}/cancel", guard.RequirePermission(features.PermInventoryModify, features.CancelPurchaseOrderEndpoint(m.cancelPurchaseOrder)))
	mux.Handle("GET /api/inventory/stock", features.GetStockItemsEndpoint(m.getStockItems))
	mux.Handle("GET /api/inventory/stock/{productId}", features.GetStockByProductEndpoint(m.getStockByProduct))
	mux.Handle("POST /api/inventory/stock/{productId}/restock", guard.RequirePermission(features.PermInventoryModify, features.RestockItemEndpoint(m.restockItem)))
	mux.Handle("PUT /api/inventory/stock/{productId}/adjust", guard.RequirePermission(features.PermInventoryModify, features.AdjustStockEndpoint(m.adjustStock)))
	mux.Handle("GET /api/inventory/movements", guard.RequirePermission(features.PermInventoryRead, features.GetStockMovementsEndpoint(m.getStockMovements)))
}
