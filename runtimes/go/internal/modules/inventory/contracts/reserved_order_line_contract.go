package contracts

import "github.com/google/uuid"

type ReservedOrderLineContract struct {
	ProductID   uuid.UUID `json:"productId"`
	SKU         string    `json:"sku"`
	ProductName string    `json:"productName"`
	Quantity    int       `json:"quantity"`
}
