package domain

type StockMovementType string

const (
	MovementInitialStock StockMovementType = "InitialStock"
	MovementRestock      StockMovementType = "Restock"
	MovementAdjustment   StockMovementType = "Adjustment"
	MovementReserved     StockMovementType = "Reserved"
	MovementReleased     StockMovementType = "Released"
	MovementDispatched   StockMovementType = "Dispatched"
)
