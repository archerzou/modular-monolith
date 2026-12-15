package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	invcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

type CreateShipmentForOrderCommand struct {
	OrderID            uuid.UUID
	OrderNumber        string
	CustomerID         *uuid.UUID
	RecipientName      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Items              []shpdomain.ShipmentItemInput
}

type CreateShipmentForOrderHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewCreateShipmentForOrderHandler(db *database.DB, clock common.Clock) *CreateShipmentForOrderHandler {
	return &CreateShipmentForOrderHandler{db: db, clock: clock}
}

func (h *CreateShipmentForOrderHandler) Handle(ctx context.Context, cmd CreateShipmentForOrderCommand) error {
	existing, err := h.db.GetShipmentByOrder(ctx, cmd.OrderID)
	if err != nil || existing != nil {
		return err
	}
	sh := shpdomain.CreateShipment(
		cmd.OrderID,
		cmd.OrderNumber,
		cmd.RecipientName,
		cmd.ShippingStreet,
		cmd.ShippingCity,
		cmd.ShippingCountry,
		cmd.ShippingPostalCode,
		cmd.Items,
		h.clock.NowUTC(),
	)
	sh.CustomerID = cmd.CustomerID
	return h.db.InsertShipment(ctx, sh)
}

// OrderStockReservedIntegrationEventHandler creates the shipment once stock is reserved,
// unless the order was already cancelled.
type OrderStockReservedIntegrationEventHandler struct {
	handler *CreateShipmentForOrderHandler
}

func NewOrderStockReservedIntegrationEventHandler(handler *CreateShipmentForOrderHandler) *OrderStockReservedIntegrationEventHandler {
	return &OrderStockReservedIntegrationEventHandler{handler: handler}
}

func (h *OrderStockReservedIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt invcontracts.OrderStockReservedIntegrationEvent) error {
	if err := database.LockOrder(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	cancelled, err := database.WasOrderCancelled(ctx, tx, evt.OrderID)
	if err != nil || cancelled {
		return err
	}
	items := make([]shpdomain.ShipmentItemInput, 0, len(evt.ReservedItems))
	for _, i := range evt.ReservedItems {
		items = append(items, shpdomain.ShipmentItemInput{
			ProductID:   i.ProductID,
			SKU:         i.SKU,
			ProductName: i.ProductName,
			Quantity:    i.Quantity,
		})
	}
	return h.handler.Handle(ctx, CreateShipmentForOrderCommand{
		OrderID:            evt.OrderID,
		OrderNumber:        evt.OrderNumber,
		CustomerID:         evt.CustomerID,
		RecipientName:      evt.RecipientName,
		ShippingStreet:     evt.ShippingStreet,
		ShippingCity:       evt.ShippingCity,
		ShippingCountry:    evt.ShippingCountry,
		ShippingPostalCode: evt.ShippingPostalCode,
		Items:              items,
	})
}
