package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeProductDiscontinued = "ProductDiscontinuedDomainEvent"

type ProductDiscontinuedDomainEvent struct {
	domain.BaseDomainEvent
	ProductID uuid.UUID `json:"productId"`
	SKU       string    `json:"sku"`
}
