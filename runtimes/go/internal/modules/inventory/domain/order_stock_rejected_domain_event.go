package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeOrderStockRejected = "OrderStockRejectedDomainEvent"

type OrderStockRejectedDomainEvent struct {
	domain.BaseDomainEvent
	OrderID     uuid.UUID `json:"orderId"`
	OrderNumber string    `json:"orderNumber"`
	Reason      string    `json:"reason"`
}
