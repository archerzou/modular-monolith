package domain

import (
	"fmt"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func ErrCategoryNotFound(id uuid.UUID) domain.Error {
	return domain.NewNotFound("Catalog.CategoryNotFound", fmt.Sprintf("Category '%s' was not found.", id))
}

var ErrCategorySlugExists = domain.NewConflict("Catalog.CategorySlugExists", "A category with the same slug already exists.")
