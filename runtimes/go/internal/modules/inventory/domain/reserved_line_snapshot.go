package domain

import "github.com/google/uuid"

type ReservedLineSnapshot struct {
	ProductID   uuid.UUID `json:"productId"`
	SKU         string    `json:"sku"`
	ProductName string    `json:"productName"`
	Quantity    int       `json:"quantity"`
}
