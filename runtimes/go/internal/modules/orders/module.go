// Package orders is the Orders module: customer projection, order placement and the stock saga.
package orders

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/inbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/features"
)

const SchemaName = database.SchemaName

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return database.Migrate(ctx, pool)
}

// Module holds the orders use case handlers and the outbox processor.
type Module struct {
	Outbox *outbox.Processor

	placeOrder        *features.PlaceOrderHandler
	cancelOrder       *features.CancelOrderHandler
	getOrderByID      *features.GetOrderByIDHandler
	getOrders         *features.GetOrdersHandler
	getOrdersOverview *features.GetOrdersOverviewHandler
}

// New wires the orders handlers, subscribes its integration event handlers and builds its outbox processor.
func New(
	pool *pgxpool.Pool,
	catalog catcontracts.CatalogPublicAPI,
	clock common.Clock,
	eventBus eventbus.Bus,
	subs *eventbus.Subscriptions,
	tracer *common.Telemetry,
	outboxOpts outbox.Options,
) *Module {
	signal := outbox.NewSignal()
	db := database.NewDB(pool, signal)

	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.user-registered", "UserRegisteredIntegrationEventHandler",
		features.NewUserRegisteredIntegrationEventHandler(features.NewUpsertCustomerHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.user-profile-updated", "UserProfileUpdatedIntegrationEventHandler",
		features.NewUserProfileUpdatedIntegrationEventHandler(features.NewUpsertCustomerHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.order-stock-reserved", "OrderStockReservedIntegrationEventHandler",
		features.NewOrderStockReservedIntegrationEventHandler(features.NewConfirmOrderStockHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.order-stock-rejected", "OrderStockRejectedIntegrationEventHandler",
		features.NewOrderStockRejectedIntegrationEventHandler(features.NewRejectOrderStockHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.shipment-dispatched", "ShipmentDispatchedIntegrationEventHandler",
		features.NewShipmentDispatchedIntegrationEventHandler(features.NewMarkOrderShippedHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.shipment-fulfilment-started", "ShipmentFulfilmentStartedIntegrationEventHandler",
		features.NewShipmentFulfilmentStartedIntegrationEventHandler(features.NewMarkOrderFulfilmentStartedHandler(db, clock)).Handle)
	inbox.Subscribe(subs, pool, database.SchemaName,
		"orders.shipment-delivered", "ShipmentDeliveredIntegrationEventHandler",
		features.NewShipmentDeliveredIntegrationEventHandler(features.NewMarkOrderDeliveredHandler(db, clock)).Handle)

	domainEventHandlers := map[string][]outbox.Handler{
		orddomain.EventTypeOrderPlaced: {
			outbox.On("OrderPlacedDomainEventHandler", features.NewOrderPlacedDomainEventHandler(eventBus).Handle),
		},
		orddomain.EventTypeOrderCancelled: {
			outbox.On("OrderCancelledDomainEventHandler", features.NewOrderCancelledDomainEventHandler(eventBus).Handle),
		},
	}

	return &Module{
		Outbox:            outbox.NewProcessor("Orders", database.SchemaName, pool, signal, domainEventHandlers, tracer, outboxOpts),
		placeOrder:        features.NewPlaceOrderHandler(db, catalog, clock),
		cancelOrder:       features.NewCancelOrderHandler(db, clock),
		getOrderByID:      features.NewGetOrderByIDHandler(pool),
		getOrders:         features.NewGetOrdersHandler(pool),
		getOrdersOverview: features.NewGetOrdersOverviewHandler(pool),
	}
}

// MapEndpoints registers the orders HTTP endpoints.
func (m *Module) MapEndpoints(mux *web.Router, guard *auth.Guard) {
	mux.Handle("POST /api/orders", guard.RequirePermission(features.PermOrdersCreate, features.PlaceOrderEndpoint(m.placeOrder)))
	mux.Handle("GET /api/orders", guard.RequirePermission(features.PermOrdersRead, features.GetOrdersEndpoint(m.getOrders)))
	mux.Handle("GET /api/orders/overview", guard.RequirePermission(features.PermOrdersRead, features.GetOrdersOverviewEndpoint(m.getOrdersOverview)))
	mux.Handle("GET /api/orders/{id}", guard.RequirePermission(features.PermOrdersRead, features.GetOrderByIDEndpoint(m.getOrderByID)))
	mux.Handle("POST /api/orders/{id}/cancel", guard.RequirePermission(features.PermOrdersCreate, features.CancelOrderEndpoint(m.cancelOrder)))
}
