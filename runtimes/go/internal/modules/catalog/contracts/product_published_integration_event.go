package contracts

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventNameProductPublished = "ProductPublishedIntegrationEvent"

type ProductPublishedIntegrationEvent struct {
	ID            uuid.UUID    `json:"id"`
	OccurredAtUTC time.Time    `json:"occurredOnUtc"`
	ProductID     uuid.UUID    `json:"productId"`
	SKU           string       `json:"sku"`
	Name          string       `json:"name"`
	UnitPrice     domain.Money `json:"unitPrice"`
	Currency      string       `json:"currency"`
}

func (e ProductPublishedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ProductPublishedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ProductPublishedIntegrationEvent) EventTypeName() string    { return EventNameProductPublished }
