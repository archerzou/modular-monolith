package contracts

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventNameProductPriceUpdated = "ProductPriceUpdatedIntegrationEvent"

type ProductPriceUpdatedIntegrationEvent struct {
	ID                uuid.UUID    `json:"id"`
	OccurredAtUTC     time.Time    `json:"occurredOnUtc"`
	ProductID         uuid.UUID    `json:"productId"`
	SKU               string       `json:"sku"`
	PreviousUnitPrice domain.Money `json:"previousUnitPrice"`
	NewUnitPrice      domain.Money `json:"newUnitPrice"`
	Currency          string       `json:"currency"`
}

func (e ProductPriceUpdatedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e ProductPriceUpdatedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e ProductPriceUpdatedIntegrationEvent) EventTypeName() string {
	return EventNameProductPriceUpdated
}
