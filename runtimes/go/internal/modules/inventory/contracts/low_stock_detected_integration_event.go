package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameLowStockDetected = "LowStockDetectedIntegrationEvent"

type LowStockDetectedIntegrationEvent struct {
	ID                uuid.UUID `json:"id"`
	OccurredAtUTC     time.Time `json:"occurredOnUtc"`
	ProductID         uuid.UUID `json:"productId"`
	SKU               string    `json:"sku"`
	ProductName       string    `json:"productName"`
	AvailableQuantity int       `json:"availableQuantity"`
	ReorderThreshold  int       `json:"reorderThreshold"`
}

func (e LowStockDetectedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e LowStockDetectedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e LowStockDetectedIntegrationEvent) EventTypeName() string    { return EventNameLowStockDetected }
