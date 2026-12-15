package contracts

import (
	"context"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

// ProductSnapshot represents an active catalog SKU validated synchronously during order placement.
type ProductSnapshot struct {
	ProductID   uuid.UUID
	SKU         string
	Name        string
	UnitPrice   domain.Money
	Currency    string
	WeightGrams int
}

// CatalogPublicAPI exposes read-only synchronous product snapshotting across bounded contexts.
type CatalogPublicAPI interface {
	GetActiveProductsByIDs(ctx context.Context, productIDs []uuid.UUID) (map[uuid.UUID]ProductSnapshot, error)
}
