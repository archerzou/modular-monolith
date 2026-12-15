package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameShipmentFulfilmentStarted = "ShipmentFulfilmentStartedIntegrationEvent"

// ShipmentFulfilmentStartedIntegrationEvent tells Orders the warehouse started work, so the order can no longer be cancelled.
type ShipmentFulfilmentStartedIntegrationEvent struct {
	ID             uuid.UUID `json:"id"`
	OccurredAtUTC  time.Time `json:"occurredOnUtc"`
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
}

func (e ShipmentFulfilmentStartedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ShipmentFulfilmentStartedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ShipmentFulfilmentStartedIntegrationEvent) EventTypeName() string {
	return EventNameShipmentFulfilmentStarted
}
