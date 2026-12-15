package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeShipmentDispatched = "ShipmentDispatchedDomainEvent"

type ShipmentDispatchedDomainEvent struct {
	domain.BaseDomainEvent
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
	Carrier        string    `json:"carrier"`
	TrackingCode   string    `json:"trackingCode"`
}
