package domain

import "github.com/google/uuid"

type ShipmentItem struct {
	ID          uuid.UUID
	ShipmentID  uuid.UUID
	ProductID   uuid.UUID
	SKU         string
	ProductName string
	Quantity    int
}
