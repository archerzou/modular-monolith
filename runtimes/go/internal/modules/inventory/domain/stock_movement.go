package domain

import (
	"time"

	"github.com/google/uuid"
)

type StockMovement struct {
	ID            uuid.UUID
	StockItemID   uuid.UUID
	ProductID     uuid.UUID
	SKU           string
	MovementType  StockMovementType
	QuantityDelta int
	Reference     string
	OccurredAtUTC time.Time
}

func newMovement(stockItemID, productID uuid.UUID, sku string, mType StockMovementType, delta int, ref string, now time.Time) StockMovement {
	return StockMovement{
		ID:            uuid.Must(uuid.NewV7()),
		StockItemID:   stockItemID,
		ProductID:     productID,
		SKU:           sku,
		MovementType:  mType,
		QuantityDelta: delta,
		Reference:     ref,
		OccurredAtUTC: now.UTC(),
	}
}
