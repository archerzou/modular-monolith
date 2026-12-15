package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type OrderItem struct {
	ID          uuid.UUID
	OrderID     uuid.UUID
	ProductID   uuid.UUID
	SKU         string
	ProductName string
	Quantity    int
	UnitPrice   domain.Money
	LineTotal   domain.Money
}
