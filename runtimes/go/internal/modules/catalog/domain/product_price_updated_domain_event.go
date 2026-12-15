package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeProductPriceUpdated = "ProductPriceUpdatedDomainEvent"

type ProductPriceUpdatedDomainEvent struct {
	domain.BaseDomainEvent
	ProductID         uuid.UUID    `json:"productId"`
	SKU               string       `json:"sku"`
	PreviousUnitPrice domain.Money `json:"previousUnitPrice"`
	NewUnitPrice      domain.Money `json:"newUnitPrice"`
	Currency          string       `json:"currency"`
}
