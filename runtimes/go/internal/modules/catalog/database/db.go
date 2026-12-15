package database

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

// DB is the catalog module database: aggregate persistence and outbox writes.
type DB struct {
	pool   *pgxpool.Pool
	signal *outbox.Signal
}

func NewDB(pool *pgxpool.Pool, signal *outbox.Signal) *DB {
	return &DB{pool: pool, signal: signal}
}

// IsDuplicateCategorySlug reports whether err is the unique violation of categories.slug.
func IsDuplicateCategorySlug(err error) bool {
	return common.IsUniqueViolation(err, "ix_categories_slug")
}

// IsDuplicateSKU reports whether err is the unique violation of products.sku.
func IsDuplicateSKU(err error) bool {
	return common.IsUniqueViolation(err, "ix_products_sku")
}

func (s *DB) CategoryExistsBySlug(ctx context.Context, slug string) (bool, error) {
	const sql = `SELECT EXISTS (SELECT 1 FROM catalog.categories WHERE slug = $1)`
	var exists bool
	err := s.pool.QueryRow(ctx, sql, slug).Scan(&exists)
	return exists, err
}

func (s *DB) GetCategoryByID(ctx context.Context, id uuid.UUID) (*catdomain.Category, error) {
	const sql = `SELECT id, slug, name, description, created_at_utc FROM catalog.categories WHERE id = $1`
	var c catdomain.Category
	err := s.pool.QueryRow(ctx, sql, id).Scan(&c.ID, &c.Slug, &c.Name, &c.Description, &c.CreatedAtUTC)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &c, nil
}

func (s *DB) InsertCategory(ctx context.Context, cat *catdomain.Category) error {
	const sql = `
		INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)
		VALUES ($1, $2, $3, $4, $5)`
	_, err := s.pool.Exec(ctx, sql, cat.ID, cat.Slug, cat.Name, cat.Description, cat.CreatedAtUTC)
	return err
}

func (s *DB) ProductExistsBySKU(ctx context.Context, sku string) (bool, error) {
	const sql = `SELECT EXISTS (SELECT 1 FROM catalog.products WHERE sku = $1)`
	var exists bool
	err := s.pool.QueryRow(ctx, sql, sku).Scan(&exists)
	return exists, err
}

// ChangeProduct loads the product with a row lock, applies change and writes it back with its outbox events,
// all in one transaction, so concurrent commands on one product run one after the other.
func (s *DB) ChangeProduct(
	ctx context.Context,
	id uuid.UUID,
	change func(*catdomain.Product) domain.Result[struct{}],
) (domain.Result[struct{}], error) {
	var result domain.Result[struct{}]
	err := common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		prod, err := getProductForUpdate(ctx, tx, id)
		if err != nil {
			return err
		}
		if prod == nil {
			result = domain.FailureUnit(catdomain.ErrProductNotFound(id))
			return nil
		}
		if result = change(prod); result.IsFailure() {
			return nil
		}
		return saveProduct(ctx, tx, prod, afterCommit, s.signal)
	})
	return result, err
}

func getProductForUpdate(ctx context.Context, tx pgx.Tx, id uuid.UUID) (*catdomain.Product, error) {
	const sql = `
		SELECT id, category_id, sku, name, description, unit_price, currency, weight_grams,
		       status, created_at_utc, updated_at_utc
		FROM catalog.products
		WHERE id = $1
		FOR UPDATE`
	var p catdomain.Product
	var statusStr string
	err := tx.QueryRow(ctx, sql, id).Scan(
		&p.ID,
		&p.CategoryID,
		&p.SKU,
		&p.Name,
		&p.Description,
		&p.UnitPrice,
		&p.Currency,
		&p.WeightGrams,
		&statusStr,
		&p.CreatedAtUTC,
		&p.UpdatedAtUTC,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	p.Status = catdomain.ProductStatus(statusStr)
	return &p, nil
}

func (s *DB) InsertProduct(ctx context.Context, p *catdomain.Product) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	const sql = `
		INSERT INTO catalog.products (
			id, category_id, sku, name, description, unit_price, currency,
			weight_grams, status, created_at_utc, updated_at_utc
		) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`
	if _, err := tx.Exec(
		ctx,
		sql,
		p.ID,
		p.CategoryID,
		p.SKU,
		p.Name,
		p.Description,
		p.UnitPrice,
		p.Currency,
		p.WeightGrams,
		string(p.Status),
		p.CreatedAtUTC,
		p.UpdatedAtUTC,
	); err != nil {
		return err
	}

	events := p.DomainEvents()
	if err := outbox.InsertEvents(ctx, tx, SchemaName, events); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	p.ClearDomainEvents()
	if len(events) > 0 {
		s.signal.Notify()
	}
	return nil
}

func saveProduct(ctx context.Context, tx pgx.Tx, p *catdomain.Product, afterCommit func(func()), signal *outbox.Signal) error {
	const sql = `
		UPDATE catalog.products
		SET name = $2, description = $3, unit_price = $4, weight_grams = $5, status = $6, updated_at_utc = $7
		WHERE id = $1`
	if _, err := tx.Exec(
		ctx,
		sql,
		p.ID,
		p.Name,
		p.Description,
		p.UnitPrice,
		p.WeightGrams,
		string(p.Status),
		p.UpdatedAtUTC,
	); err != nil {
		return err
	}

	events := p.DomainEvents()
	if err := outbox.InsertEvents(ctx, tx, SchemaName, events); err != nil {
		return err
	}
	p.ClearDomainEvents()
	if len(events) > 0 {
		afterCommit(signal.Notify)
	}
	return nil
}
