package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeShipmentFulfilmentStarted = "ShipmentFulfilmentStartedDomainEvent"

// ShipmentFulfilmentStartedDomainEvent is raised when a shipment leaves Pending (picking, packing or dispatch).
type ShipmentFulfilmentStartedDomainEvent struct {
	domain.BaseDomainEvent
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
}
