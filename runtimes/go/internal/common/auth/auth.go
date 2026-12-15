package auth

import (
	"context"

	"github.com/google/uuid"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

// UserPermissions holds the resolved internal user ID and RBAC permission codes.
type UserPermissions struct {
	UserID      uuid.UUID
	Permissions map[string]struct{}
}

func (u UserPermissions) Has(permission string) bool {
	_, ok := u.Permissions[permission]
	return ok
}

// ExternalIdentity holds claims extracted from an external OIDC bearer token.
type ExternalIdentity struct {
	IdentityID string
	Email      string
	FirstName  string
	LastName   string
}

// TokenClaims represents validated bearer token claims attached to an HTTP request.
type TokenClaims struct {
	Subject    string
	IdentityID string
	Email      string
	IsOIDC     bool
	FirstName  string
	LastName   string
}

// PermissionService is the seam the Users module implements so the guard can resolve RBAC permissions
// (and optionally provision OIDC users) without common importing a module.
type PermissionService interface {
	GetUserPermissions(ctx context.Context, identityID string) (domain.Result[UserPermissions], error)
	GetOrProvisionExternalUser(ctx context.Context, ext ExternalIdentity) (domain.Result[UserPermissions], error)
}

// System permissions guard the host's own endpoints.
const (
	PermSystemRead   = "system:read"
	PermSystemManage = "system:manage"
)
