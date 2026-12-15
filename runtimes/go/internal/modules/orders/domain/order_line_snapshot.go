package domain

import (
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type OrderLineSnapshot struct {
	ProductID   uuid.UUID    `json:"productId"`
	SKU         string       `json:"sku"`
	ProductName string       `json:"productName"`
	Quantity    int          `json:"quantity"`
	UnitPrice   domain.Money `json:"unitPrice"`
}
