package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameShipmentDispatched = "ShipmentDispatchedIntegrationEvent"

type ShipmentDispatchedIntegrationEvent struct {
	ID             uuid.UUID `json:"id"`
	OccurredAtUTC  time.Time `json:"occurredOnUtc"`
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
	Carrier        string    `json:"carrier"`
	TrackingCode   string    `json:"trackingCode"`
}

func (e ShipmentDispatchedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ShipmentDispatchedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ShipmentDispatchedIntegrationEvent) EventTypeName() string {
	return EventNameShipmentDispatched
}
