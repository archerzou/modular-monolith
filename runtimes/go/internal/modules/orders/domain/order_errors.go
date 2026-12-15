package domain

import (
	"fmt"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func ErrOrderNotFound(id uuid.UUID) domain.Error {
	return domain.NewNotFound("Orders.NotFound", fmt.Sprintf("Order '%s' was not found.", id))
}

func ErrCustomerNotFound(id uuid.UUID) domain.Error {
	return domain.NewNotFound("Orders.CustomerNotFound", fmt.Sprintf("Customer '%s' has not been registered in Orders.", id))
}

func ErrProductUnavailable(productID uuid.UUID) domain.Error {
	return domain.NewProblem("Orders.ProductUnavailable", fmt.Sprintf("Product '%s' is not active in the catalog.", productID))
}

func ErrCannotCancelInStatus(status OrderStatus) domain.Error {
	return domain.NewConflict("Orders.CannotCancel", fmt.Sprintf("Order in status '%s' cannot be cancelled.", status))
}

var (
	ErrEmptyOrder        = domain.NewProblem("Orders.EmptyItems", "An order must contain at least one line item.")
	ErrFulfilmentStarted = domain.NewConflict("Orders.FulfilmentStarted", "The warehouse has started picking this order, so it can no longer be cancelled.")
	ErrMixedCurrencies   = domain.NewProblem("Orders.MixedCurrencies", "All items in an order must share the same currency.")
)
