package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeLowStockDetected = "LowStockDetectedDomainEvent"

type LowStockDetectedDomainEvent struct {
	domain.BaseDomainEvent
	ProductID         uuid.UUID `json:"productId"`
	SKU               string    `json:"sku"`
	ProductName       string    `json:"productName"`
	AvailableQuantity int       `json:"availableQuantity"`
	ReorderThreshold  int       `json:"reorderThreshold"`
}
