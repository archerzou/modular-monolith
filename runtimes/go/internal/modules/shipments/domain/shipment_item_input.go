package domain

import "github.com/google/uuid"

type ShipmentItemInput struct {
	ProductID   uuid.UUID
	SKU         string
	ProductName string
	Quantity    int
}
