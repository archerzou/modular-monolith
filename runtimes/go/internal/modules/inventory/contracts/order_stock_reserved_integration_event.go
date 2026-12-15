package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameOrderStockReserved = "OrderStockReservedIntegrationEvent"

type OrderStockReservedIntegrationEvent struct {
	ID                 uuid.UUID                   `json:"id"`
	OccurredAtUTC      time.Time                   `json:"occurredOnUtc"`
	OrderID            uuid.UUID                   `json:"orderId"`
	OrderNumber        string                      `json:"orderNumber"`
	CustomerID         *uuid.UUID                  `json:"customerId,omitempty"`
	RecipientName      string                      `json:"recipientName"`
	ShippingStreet     string                      `json:"shippingStreet"`
	ShippingCity       string                      `json:"shippingCity"`
	ShippingCountry    string                      `json:"shippingCountry"`
	ShippingPostalCode string                      `json:"shippingPostalCode"`
	ReservedItems      []ReservedOrderLineContract `json:"reservedItems"`
}

func (e OrderStockReservedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e OrderStockReservedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e OrderStockReservedIntegrationEvent) EventTypeName() string {
	return EventNameOrderStockReserved
}
