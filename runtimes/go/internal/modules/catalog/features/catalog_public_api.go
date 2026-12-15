package features

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
)

// CatalogPublicAPI implements the catalog's synchronous read-only contract used during order placement.
type CatalogPublicAPI struct {
	pool *pgxpool.Pool
}

func NewCatalogPublicAPI(pool *pgxpool.Pool) *CatalogPublicAPI {
	return &CatalogPublicAPI{pool: pool}
}

func (c *CatalogPublicAPI) GetActiveProductsByIDs(ctx context.Context, productIDs []uuid.UUID) (map[uuid.UUID]catcontracts.ProductSnapshot, error) {
	result := make(map[uuid.UUID]catcontracts.ProductSnapshot)
	if len(productIDs) == 0 {
		return result, nil
	}

	const sql = `
		SELECT id, sku, name, unit_price, currency, weight_grams
		FROM catalog.products
		WHERE id = ANY($1) AND status = 'Active'`

	rows, err := c.pool.Query(ctx, sql, productIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var snap catcontracts.ProductSnapshot
		if err := rows.Scan(&snap.ProductID, &snap.SKU, &snap.Name, &snap.UnitPrice, &snap.Currency, &snap.WeightGrams); err != nil {
			return nil, err
		}
		snap.UnitPrice = domain.RoundMoney(snap.UnitPrice)
		result[snap.ProductID] = snap
	}
	return result, rows.Err()
}
