package domain

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeShipmentDelivered = "ShipmentDeliveredDomainEvent"

type ShipmentDeliveredDomainEvent struct {
	domain.BaseDomainEvent
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
	DeliveredAtUTC time.Time `json:"deliveredAtUtc"`
}
