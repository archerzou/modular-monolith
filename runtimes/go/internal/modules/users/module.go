// Package users is the Users module: accounts, credentials, JWT issuance and RBAC permissions.
package users

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/database"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/features"
)

const SchemaName = database.SchemaName

func Migrate(ctx context.Context, pool *pgxpool.Pool) error {
	return database.Migrate(ctx, pool)
}

// Module holds the users use case handlers, the permission service used by the HTTP guard and the outbox processor.
type Module struct {
	Outbox            *outbox.Processor
	PermissionService *features.PermissionService

	authMode          string
	registerUser      *features.RegisterUserHandler
	loginUser         *features.LoginUserHandler
	getUser           *features.GetUserHandler
	getUsers          *features.GetUsersHandler
	updateUserProfile *features.UpdateUserProfileHandler
	changeUserRole    *features.ChangeUserRoleHandler
}

// New wires the users handlers and builds its outbox processor.
func New(
	pool *pgxpool.Pool,
	authMode string,
	hasher *auth.Argon2idPasswordHasher,
	jwtMgr *auth.JWTManager,
	clock common.Clock,
	cache *auth.Cache,
	eventBus eventbus.Bus,
	tracer *common.Telemetry,
	outboxOpts outbox.Options,
) *Module {
	signal := outbox.NewSignal()
	db := database.NewDB(pool, signal)
	getUser := features.NewGetUserHandler(pool)

	domainEventHandlers := map[string][]outbox.Handler{
		usersdomain.EventTypeUserRegistered: {
			outbox.On("UserRegisteredDomainEventHandler", features.NewUserRegisteredDomainEventHandler(getUser, eventBus).Handle),
		},
		usersdomain.EventTypeUserProfileUpdated: {
			outbox.On("UserProfileUpdatedDomainEventHandler", features.NewUserProfileUpdatedDomainEventHandler(eventBus).Handle),
		},
	}

	return &Module{
		Outbox: outbox.NewProcessor("Users", database.SchemaName, pool, signal, domainEventHandlers, tracer, outboxOpts),
		PermissionService: features.NewPermissionService(
			features.NewGetUserPermissionsHandler(pool),
			features.NewProvisionExternalUserHandler(db, clock),
		),
		authMode:          authMode,
		registerUser:      features.NewRegisterUserHandler(db, hasher, clock),
		loginUser:         features.NewLoginUserHandler(db, pool, hasher, jwtMgr),
		getUser:           getUser,
		getUsers:          features.NewGetUsersHandler(pool),
		updateUserProfile: features.NewUpdateUserProfileHandler(db, clock),
		changeUserRole:    features.NewChangeUserRoleHandler(db, cache),
	}
}

// MapEndpoints registers the users HTTP endpoints.
func (m *Module) MapEndpoints(mux *web.Router, guard *auth.Guard, authLimiter *web.RateLimiter) {
	mux.Handle("POST /api/users/register", authLimiter.Limit(features.RegisterUserEndpoint(m.registerUser, m.authMode)))
	mux.Handle("POST /api/users/login", authLimiter.Limit(features.LoginUserEndpoint(m.loginUser, m.authMode)))
	mux.Handle("GET /api/users/me", guard.RequirePermission(features.PermUsersRead, features.GetCurrentUserEndpoint(m.getUser)))
	mux.Handle("GET /api/users", guard.RequirePermission(features.PermUsersModify, features.GetUsersEndpoint(m.getUsers)))
	mux.Handle("PUT /api/users/me/profile", guard.RequirePermission(features.PermUsersRead, features.UpdateUserProfileEndpoint(m.updateUserProfile)))
	mux.Handle("PUT /api/users/{id}/role", guard.RequirePermission(features.PermUsersModify, features.ChangeUserRoleEndpoint(m.changeUserRole)))
}

// DemoUser is a demo account created at startup when demo seeding is enabled.
type DemoUser struct {
	Email     string
	Password  string
	FirstName string
	LastName  string
	Role      string
}

// SeedDemoUsers registers the demo accounts. Accounts that already exist are left unchanged.
func (m *Module) SeedDemoUsers(ctx context.Context, demoUsers []DemoUser) error {
	for _, u := range demoUsers {
		role, ok := usersdomain.RoleFromName(u.Role)
		if !ok {
			return fmt.Errorf("demo user %s has unknown role %q", u.Email, u.Role)
		}
		_, err := m.registerUser.HandleWithRole(ctx, features.RegisterUserCommand{
			Email:     u.Email,
			Password:  u.Password,
			FirstName: u.FirstName,
			LastName:  u.LastName,
		}, role)
		if err != nil {
			return err
		}
	}
	return nil
}
