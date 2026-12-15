// Package shipments is the Shipments module: warehouse fulfillment from picking to delivery.
package shipments

import (
	"context"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/inbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/features"
)

const SchemaName = database.SchemaName

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return database.Migrate(ctx, pool)
}

// Module holds the shipments use case handlers and the outbox processor.
type Module struct {
	Outbox *outbox.Processor

	startPicking    *features.StartShipmentPickingHandler
	markPacked      *features.MarkShipmentPackedHandler
	dispatch        *features.DispatchShipmentHandler
	confirmDelivery *features.ConfirmShipmentDeliveryHandler
	getShipments    *features.GetShipmentsHandler
	getShipmentByID *features.GetShipmentByIDHandler
}

// New wires the shipments handlers, subscribes its integration event handlers and builds its outbox processor.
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

	orderStockReserved := features.NewOrderStockReservedIntegrationEventHandler(features.NewCreateShipmentForOrderHandler(db, clock))
	inbox.Subscribe(subs, pool, database.SchemaName,
		"shipments.order-stock-reserved", "OrderStockReservedIntegrationEventHandler",
		orderStockReserved.Handle)

	orderCancelled := features.NewOrderCancelledIntegrationEventHandler(features.NewCancelShipmentByOrderHandler(db, clock))
	inbox.Subscribe(subs, pool, database.SchemaName,
		"shipments.order-cancelled", "OrderCancelledIntegrationEventHandler",
		orderCancelled.Handle)

	domainEventHandlers := map[string][]outbox.Handler{
		shpdomain.EventTypeShipmentFulfilmentStarted: {
			outbox.On("ShipmentFulfilmentStartedDomainEventHandler", features.NewShipmentFulfilmentStartedDomainEventHandler(eventBus).Handle),
		},
		shpdomain.EventTypeShipmentDispatched: {
			outbox.On("ShipmentDispatchedDomainEventHandler", features.NewShipmentDispatchedDomainEventHandler(eventBus).Handle),
		},
		shpdomain.EventTypeShipmentDelivered: {
			outbox.On("ShipmentDeliveredDomainEventHandler", features.NewShipmentDeliveredDomainEventHandler(eventBus).Handle),
		},
	}

	return &Module{
		Outbox:          outbox.NewProcessor("Shipments", database.SchemaName, pool, signal, domainEventHandlers, tracer, outboxOpts),
		startPicking:    features.NewStartShipmentPickingHandler(db, clock),
		markPacked:      features.NewMarkShipmentPackedHandler(db, clock),
		dispatch:        features.NewDispatchShipmentHandler(db, clock),
		confirmDelivery: features.NewConfirmShipmentDeliveryHandler(db, clock),
		getShipments:    features.NewGetShipmentsHandler(pool),
		getShipmentByID: features.NewGetShipmentByIDHandler(pool),
	}
}

// MapEndpoints registers the shipments HTTP endpoints.
func (m *Module) MapEndpoints(mux *web.Router, guard *auth.Guard) {
	mux.Handle("GET /api/shipments", guard.RequirePermission(features.PermShipmentsRead, features.GetShipmentsEndpoint(m.getShipments)))
	mux.Handle("GET /api/shipments/{id}", guard.RequirePermission(features.PermShipmentsRead, features.GetShipmentByIDEndpoint(m.getShipmentByID)))
	mux.Handle("POST /api/shipments/{id}/start-picking", guard.RequirePermission(features.PermShipmentsManage, features.StartShipmentPickingEndpoint(m.startPicking)))
	mux.Handle("POST /api/shipments/{id}/pack", guard.RequirePermission(features.PermShipmentsManage, features.MarkShipmentPackedEndpoint(m.markPacked)))
	mux.Handle("POST /api/shipments/{id}/dispatch", guard.RequirePermission(features.PermShipmentsManage, features.DispatchShipmentEndpoint(m.dispatch)))
	mux.Handle("POST /api/shipments/{id}/deliver", guard.RequirePermission(features.PermShipmentsManage, features.ConfirmShipmentDeliveryEndpoint(m.confirmDelivery)))
}
