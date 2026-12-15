package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameOrderPlaced = "OrderPlacedIntegrationEvent"

type OrderPlacedIntegrationEvent struct {
	ID                 uuid.UUID               `json:"id"`
	OccurredAtUTC      time.Time               `json:"occurredOnUtc"`
	OrderID            uuid.UUID               `json:"orderId"`
	OrderNumber        string                  `json:"orderNumber"`
	CustomerID         uuid.UUID               `json:"customerId"`
	RecipientName      string                  `json:"recipientName,omitempty"`
	CustomerName       string                  `json:"customerName"`
	CustomerEmail      string                  `json:"customerEmail"`
	ShippingStreet     string                  `json:"shippingStreet"`
	ShippingCity       string                  `json:"shippingCity"`
	ShippingCountry    string                  `json:"shippingCountry"`
	ShippingPostalCode string                  `json:"shippingPostalCode"`
	Items              []OrderLineItemContract `json:"items"`
}

func (e OrderPlacedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e OrderPlacedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e OrderPlacedIntegrationEvent) EventTypeName() string    { return EventNameOrderPlaced }
