package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameProductDiscontinued = "ProductDiscontinuedIntegrationEvent"

type ProductDiscontinuedIntegrationEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	ProductID     uuid.UUID `json:"productId"`
	SKU           string    `json:"sku"`
}

func (e ProductDiscontinuedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ProductDiscontinuedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ProductDiscontinuedIntegrationEvent) EventTypeName() string {
	return EventNameProductDiscontinued
}
