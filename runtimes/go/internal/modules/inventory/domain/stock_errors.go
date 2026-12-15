package domain

import (
	"fmt"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func ErrStockItemNotFound(productID uuid.UUID) domain.Error {
	return domain.NewNotFound("Inventory.StockItemNotFound", fmt.Sprintf("Stock item for product '%s' was not found.", productID))
}

func ErrInsufficientStock(sku string, requested, available int) domain.Error {
	return domain.NewConflict(
		"Inventory.InsufficientStock",
		fmt.Sprintf("Insufficient available stock for SKU '%s': requested %d, available %d.", sku, requested, available),
	)
}

var (
	ErrInvalidQuantity      = domain.NewProblem("Inventory.InvalidQuantity", "Stock quantity must be positive.")
	ErrDiscontinuedProduct  = domain.NewProblem("Inventory.DiscontinuedProduct", "Cannot restock a discontinued product.")
	ErrNegativeOnHandResult = domain.NewProblem("Inventory.NegativeOnHand", "Stock adjustment cannot reduce available stock below zero.")
)
