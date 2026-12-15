package database

import (
	"context"
	_ "embed"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
)

const SchemaName = "shipments"

// schemaDDL is the module's single cumulative migration, identical in every runtime.
//
//go:embed schema.sql
var schemaDDL string

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return common.ApplyModuleSchema(ctx, pool, schemaDDL)
}
