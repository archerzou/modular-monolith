package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeOrderStockReserved = "OrderStockReservedDomainEvent"

type OrderStockReservedDomainEvent struct {
	domain.BaseDomainEvent
	OrderID            uuid.UUID              `json:"orderId"`
	OrderNumber        string                 `json:"orderNumber"`
	CustomerID         *uuid.UUID             `json:"customerId,omitempty"`
	RecipientName      string                 `json:"recipientName"`
	ShippingStreet     string                 `json:"shippingStreet"`
	ShippingCity       string                 `json:"shippingCity"`
	ShippingCountry    string                 `json:"shippingCountry"`
	ShippingPostalCode string                 `json:"shippingPostalCode"`
	ReservedItems      []ReservedLineSnapshot `json:"reservedItems"`
}
