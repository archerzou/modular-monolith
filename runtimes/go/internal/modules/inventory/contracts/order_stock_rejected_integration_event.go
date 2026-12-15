package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameOrderStockRejected = "OrderStockRejectedIntegrationEvent"

type OrderStockRejectedIntegrationEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	OrderID       uuid.UUID `json:"orderId"`
	OrderNumber   string    `json:"orderNumber"`
	Reason        string    `json:"reason"`
}

func (e OrderStockRejectedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e OrderStockRejectedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e OrderStockRejectedIntegrationEvent) EventTypeName() string {
	return EventNameOrderStockRejected
}
