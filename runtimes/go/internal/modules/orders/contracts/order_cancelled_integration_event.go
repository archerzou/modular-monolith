package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameOrderCancelled = "OrderCancelledIntegrationEvent"

type OrderCancelledIntegrationEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	OrderID       uuid.UUID `json:"orderId"`
	OrderNumber   string    `json:"orderNumber"`
	Reason        string    `json:"reason"`
}

func (e OrderCancelledIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e OrderCancelledIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e OrderCancelledIntegrationEvent) EventTypeName() string    { return EventNameOrderCancelled }
