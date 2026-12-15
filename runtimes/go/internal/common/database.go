package common

import (
	"context"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

// NewPgPool initializes a PostgreSQL connection pool via pgxpool.
func NewPgPool(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	poolCfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse database config: %w", err)
	}
	// pgx prepares each distinct statement once per connection, and PostgreSQL's default plan_cache_mode
	// lets it keep one plan per statement instead of planning every execution. No statement needs a plan
	// made for its values: the list queries only contain the filters the caller set (see QueryFilter).
	// All six runtimes cap their pool at 64 connections, so they offer PostgreSQL the same concurrency.
	poolCfg.MaxConns = 64
	poolCfg.MinConns = 2
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("create pgx pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}
	return pool, nil
}

// IsUniqueViolation reports whether err is PostgreSQL's unique violation (SQLSTATE 23505) of the named
// constraint or unique index.
func IsUniqueViolation(err error, constraint string) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505" && pgErr.ConstraintName == constraint
}

// QueryFilter collects the conditions a list query applies and their arguments. A filter the caller did
// not set stays out of the statement, so every statement has one plan that PostgreSQL can cache.
// pgx requires exactly one argument per placeholder, so the two are built together.
type QueryFilter struct {
	conditions []string
	args       []any
}

// Add appends a condition that takes no argument.
func (f *QueryFilter) Add(condition string) {
	f.conditions = append(f.conditions, condition)
}

// AddValue appends a condition and its argument. Every "$?" in the condition becomes the argument's placeholder.
func (f *QueryFilter) AddValue(condition string, value any) {
	f.args = append(f.args, value)
	f.Add(strings.ReplaceAll(condition, "$?", "$"+strconv.Itoa(len(f.args))))
}

// Where returns "WHERE a AND b" for the conditions added, or nothing when there are none.
func (f *QueryFilter) Where() string {
	if len(f.conditions) == 0 {
		return ""
	}
	return "WHERE " + strings.Join(f.conditions, " AND ")
}

// Placeholder returns the placeholder of the n-th argument (from 1) that follows the filter's own in Args.
func (f *QueryFilter) Placeholder(n int) string {
	return "$" + strconv.Itoa(len(f.args)+n)
}

// Args returns the filter's arguments followed by more, in placeholder order.
func (f *QueryFilter) Args(more ...any) []any {
	return append(append(make([]any, 0, len(f.args)+len(more)), f.args...), more...)
}

// VerifyZeroPublicSchemaTables fails startup if any BASE TABLE exists in PostgreSQL's public schema.
func VerifyZeroPublicSchemaTables(ctx context.Context, pool *pgxpool.Pool) error {
	const sql = `
		SELECT table_name
		FROM information_schema.tables
		WHERE table_schema = 'public'
		  AND table_type = 'BASE TABLE'
		ORDER BY table_name`

	rows, err := pool.Query(ctx, sql)
	if err != nil {
		return fmt.Errorf("query public schema tables: %w", err)
	}
	defer rows.Close()

	var leaked []string
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return err
		}
		leaked = append(leaked, name)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(leaked) > 0 {
		return fmt.Errorf("schema isolation violation: tables found in 'public' schema: %s", strings.Join(leaked, ", "))
	}
	return nil
}

// CheckSchemaReady verifies connectivity and existence of a module schema for /ready health reporting.
func CheckSchemaReady(ctx context.Context, pool *pgxpool.Pool, schemaName string) error {
	const sql = `
		SELECT EXISTS (
			SELECT 1
			FROM information_schema.schemata
			WHERE schema_name = $1
		)`
	var exists bool
	if err := pool.QueryRow(ctx, sql, schemaName).Scan(&exists); err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("schema '%s' does not exist", schemaName)
	}
	return nil
}

type ambientTxState struct {
	tx         pgx.Tx
	postCommit []func()
}

type txCtxKey struct{}

// AmbientTx retrieves an active ambient pgx.Tx (created by ExecuteWithNewTx) from ctx if present.
func AmbientTx(ctx context.Context) (pgx.Tx, func(fn func()), bool) {
	st, ok := ctx.Value(txCtxKey{}).(*ambientTxState)
	if !ok || st == nil {
		return nil, nil, false
	}
	return st.tx, func(fn func()) {
		st.postCommit = append(st.postCommit, fn)
	}, true
}

// ExecuteWithNewTx begins a new pgx.Tx, attaches it as an ambient transaction on ctx, commits on success, and fires post-commit hooks.
func ExecuteWithNewTx(ctx context.Context, pool *pgxpool.Pool, fn func(txCtx context.Context, tx pgx.Tx) error) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	state := &ambientTxState{tx: tx}
	txCtx := context.WithValue(ctx, txCtxKey{}, state)

	if err := fn(txCtx, tx); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, cb := range state.postCommit {
		cb()
	}
	return nil
}

// RunInTx executes fn inside an ambient transaction if one exists in ctx, or begins and commits a new transaction.
func RunInTx(ctx context.Context, pool *pgxpool.Pool, fn func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error) error {
	if tx, onCommit, ok := AmbientTx(ctx); ok {
		return fn(ctx, tx, onCommit)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var callbacks []func()
	addCallback := func(cb func()) {
		callbacks = append(callbacks, cb)
	}

	if err := fn(ctx, tx, addCallback); err != nil {
		return err
	}
	if err := tx.Commit(ctx); err != nil {
		return err
	}
	for _, cb := range callbacks {
		cb()
	}
	return nil
}

// migrationLockKey serialises schema migrations across every runtime and instance that shares the database.
const migrationLockKey = "modular-monolith:migrations"

// ApplyModuleSchema applies a module's single cumulative migration. The DDL is idempotent and matches the .NET
// runtime's EF Core InitialCreate exactly (including its __EFMigrationsHistory row), so any runtime can start
// on a database another runtime created.
func ApplyModuleSchema(ctx context.Context, pool *pgxpool.Pool, ddl string) error {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", migrationLockKey); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, ddl); err != nil {
		return err
	}
	return tx.Commit(ctx)
}
