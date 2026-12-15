package database

import (
	"context"
	"errors"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
)

// DB is the users module database: aggregate persistence and outbox writes.
type DB struct {
	pool   *pgxpool.Pool
	signal *outbox.Signal
}

func NewDB(pool *pgxpool.Pool, signal *outbox.Signal) *DB {
	return &DB{pool: pool, signal: signal}
}

// ExecuteInTx runs fn in one transaction, so GetByID locks the row it reads and SaveUser commits with it.
func (s *DB) ExecuteInTx(ctx context.Context, fn func(txCtx context.Context) error) error {
	return common.ExecuteWithNewTx(ctx, s.pool, func(txCtx context.Context, _ pgx.Tx) error { return fn(txCtx) })
}

// IsDuplicateEmail reports whether err is the unique violation of users.email.
func IsDuplicateEmail(err error) bool {
	return common.IsUniqueViolation(err, "ix_users_email")
}

// IsDuplicateIdentityID reports whether err is the unique violation of users.identity_id.
func IsDuplicateIdentityID(err error) bool {
	return common.IsUniqueViolation(err, "ix_users_identity_id")
}

func (s *DB) ExistsByEmail(ctx context.Context, email string) (bool, error) {
	const sql = `SELECT EXISTS (SELECT 1 FROM users.users WHERE email = $1)`
	var exists bool
	err := s.pool.QueryRow(ctx, sql, email).Scan(&exists)
	return exists, err
}

func (s *DB) GetByID(ctx context.Context, id uuid.UUID) (*usersdomain.User, error) {
	const sql = `
		SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc
		FROM users.users
		WHERE id = $1`
	return s.loadUser(ctx, sql, id)
}

func (s *DB) GetByEmail(ctx context.Context, email string) (*usersdomain.User, error) {
	const sql = `
		SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc
		FROM users.users
		WHERE email = $1`
	return s.loadUser(ctx, sql, email)
}

func (s *DB) GetByIdentityID(ctx context.Context, identityID string) (*usersdomain.User, error) {
	const sql = `
		SELECT id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc
		FROM users.users
		WHERE identity_id = $1`
	return s.loadUser(ctx, sql, identityID)
}

// loadUser reads the user and then its roles on one connection: the ambient transaction's, with the user row
// locked FOR UPDATE, or else a pooled one.
func (s *DB) loadUser(ctx context.Context, query string, arg any) (*usersdomain.User, error) {
	if tx, _, ok := common.AmbientTx(ctx); ok {
		return scanUser(ctx, tx.Conn(), query+" FOR UPDATE", arg)
	}
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return nil, err
	}
	defer conn.Release()
	return scanUser(ctx, conn.Conn(), query, arg)
}

func scanUser(ctx context.Context, conn *pgx.Conn, query string, arg any) (*usersdomain.User, error) {
	var u usersdomain.User
	err := conn.QueryRow(ctx, query, arg).Scan(
		&u.ID,
		&u.Email,
		&u.FirstName,
		&u.LastName,
		&u.PasswordHash,
		&u.IdentityID,
		&u.IsActive,
		&u.CreatedAtUTC,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}

	const rolesSQL = `SELECT role_name FROM users.user_roles WHERE user_id = $1 ORDER BY role_name ASC`
	rows, err := conn.Query(ctx, rolesSQL, u.ID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var rName string
		if err := rows.Scan(&rName); err != nil {
			return nil, err
		}
		if r, ok := usersdomain.RoleFromName(rName); ok {
			u.Roles = append(u.Roles, r)
		}
	}
	return &u, rows.Err()
}

func (s *DB) InsertUser(ctx context.Context, user *usersdomain.User) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// The user, its roles and its outbox events go in one batch: one round trip.
	batch := &pgx.Batch{}
	const insertUserSQL = `
		INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`
	batch.Queue(
		insertUserSQL,
		user.ID,
		user.Email,
		user.FirstName,
		user.LastName,
		user.PasswordHash,
		user.IdentityID,
		user.IsActive,
		user.CreatedAtUTC,
	)

	const insertRoleSQL = `INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2) ON CONFLICT DO NOTHING`
	for _, r := range user.Roles {
		batch.Queue(insertRoleSQL, user.ID, string(r))
	}

	events := user.DomainEvents()
	if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
		return err
	}
	if err := tx.SendBatch(ctx, batch).Close(); err != nil {
		return err
	}

	if err := tx.Commit(ctx); err != nil {
		return err
	}
	user.ClearDomainEvents()
	if len(events) > 0 {
		s.signal.Notify()
	}
	return nil
}

// ReplaceRoles writes only the user's roles, inside the ambient transaction when there is one.
func (s *DB) ReplaceRoles(ctx context.Context, user *usersdomain.User) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, _ func(func())) error {
		batch := &pgx.Batch{}
		batch.Queue(`DELETE FROM users.user_roles WHERE user_id = $1`, user.ID)
		for _, r := range user.Roles {
			batch.Queue(`INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)`, user.ID, string(r))
		}
		return tx.SendBatch(ctx, batch).Close()
	})
}

func (s *DB) SaveUser(ctx context.Context, user *usersdomain.User) error {
	return common.RunInTx(ctx, s.pool, func(ctx context.Context, tx pgx.Tx, afterCommit func(func())) error {
		// The user, its roles and its outbox events go in one batch: one round trip.
		batch := &pgx.Batch{}
		const updateSQL = `
			UPDATE users.users
			SET email = $2, first_name = $3, last_name = $4, password_hash = $5, identity_id = $6, is_active = $7
			WHERE id = $1`
		batch.Queue(
			updateSQL,
			user.ID,
			user.Email,
			user.FirstName,
			user.LastName,
			user.PasswordHash,
			user.IdentityID,
			user.IsActive,
		)

		const deleteRolesSQL = `DELETE FROM users.user_roles WHERE user_id = $1`
		batch.Queue(deleteRolesSQL, user.ID)

		const insertRoleSQL = `INSERT INTO users.user_roles (user_id, role_name) VALUES ($1, $2)`
		for _, r := range user.Roles {
			batch.Queue(insertRoleSQL, user.ID, string(r))
		}

		events := user.DomainEvents()
		if err := outbox.QueueEvents(ctx, batch, SchemaName, events); err != nil {
			return err
		}
		if err := tx.SendBatch(ctx, batch).Close(); err != nil {
			return err
		}
		user.ClearDomainEvents()
		if len(events) > 0 {
			afterCommit(func() { s.signal.Notify() })
		}
		return nil
	})
}
