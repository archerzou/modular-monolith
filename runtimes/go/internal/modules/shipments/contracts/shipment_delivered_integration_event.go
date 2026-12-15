package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameShipmentDelivered = "ShipmentDeliveredIntegrationEvent"

type ShipmentDeliveredIntegrationEvent struct {
	ID             uuid.UUID `json:"id"`
	OccurredAtUTC  time.Time `json:"occurredOnUtc"`
	ShipmentID     uuid.UUID `json:"shipmentId"`
	ShipmentNumber string    `json:"shipmentNumber"`
	OrderID        uuid.UUID `json:"orderId"`
	DeliveredAtUTC time.Time `json:"deliveredAtUtc"`
}

func (e ShipmentDeliveredIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ShipmentDeliveredIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ShipmentDeliveredIntegrationEvent) EventTypeName() string    { return EventNameShipmentDelivered }
