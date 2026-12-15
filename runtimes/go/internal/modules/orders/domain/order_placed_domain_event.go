package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeOrderPlaced = "OrderPlacedDomainEvent"

type OrderPlacedDomainEvent struct {
	domain.BaseDomainEvent
	OrderID            uuid.UUID           `json:"orderId"`
	OrderNumber        string              `json:"orderNumber"`
	CustomerID         uuid.UUID           `json:"customerId"`
	RecipientName      string              `json:"recipientName,omitempty"`
	CustomerName       string              `json:"customerName"`
	CustomerEmail      string              `json:"customerEmail"`
	ShippingStreet     string              `json:"shippingStreet"`
	ShippingCity       string              `json:"shippingCity"`
	ShippingCountry    string              `json:"shippingCountry"`
	ShippingPostalCode string              `json:"shippingPostalCode"`
	Items              []OrderLineSnapshot `json:"items"`
}
