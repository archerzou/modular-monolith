package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeProductPublished = "ProductPublishedDomainEvent"

type ProductPublishedDomainEvent struct {
	domain.BaseDomainEvent
	ProductID uuid.UUID    `json:"productId"`
	SKU       string       `json:"sku"`
	Name      string       `json:"name"`
	UnitPrice domain.Money `json:"unitPrice"`
	Currency  string       `json:"currency"`
}
