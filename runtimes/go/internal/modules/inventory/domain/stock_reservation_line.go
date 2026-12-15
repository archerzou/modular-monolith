package domain

import "github.com/google/uuid"

type StockReservationLine struct {
	ID                 uuid.UUID
	StockReservationID uuid.UUID
	ProductID          uuid.UUID
	SKU                string
	ProductName        string
	Quantity           int
}
