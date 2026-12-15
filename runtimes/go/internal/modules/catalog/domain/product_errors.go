package domain

import (
	"fmt"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func ErrProductNotFound(id uuid.UUID) domain.Error {
	return domain.NewNotFound("Catalog.ProductNotFound", fmt.Sprintf("Product '%s' was not found.", id))
}

func ErrDuplicateSKU(sku string) domain.Error {
	return domain.NewConflict("Catalog.DuplicateSku", fmt.Sprintf("A product with SKU '%s' already exists.", sku))
}

var (
	ErrNonPositivePrice            = domain.NewProblem("Catalog.NonPositivePrice", "Unit price must be greater than zero.")
	ErrCannotPublishDiscontinued   = domain.NewProblem("Catalog.CannotPublishDiscontinued", "A discontinued product cannot be republished.")
	ErrProductAlreadyPublished     = domain.NewConflict("Catalog.AlreadyPublished", "Product is already active in the catalog.")
	ErrCannotModifyDiscontinued    = domain.NewProblem("Catalog.ProductDiscontinued", "Discontinued products cannot be modified.")
	ErrProductNotActiveDiscontinue = domain.NewProblem("Catalog.NotActive", "Only active or draft products can be discontinued.")
)
