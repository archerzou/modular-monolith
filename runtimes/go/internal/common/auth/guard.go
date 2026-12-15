package auth

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

// AuthPrincipal holds the authenticated caller's user ID, email, identity ID, and RBAC permissions.
type AuthPrincipal struct {
	UserID      uuid.UUID
	IdentityID  string
	Email       string
	Permissions map[string]struct{}
}

func (p AuthPrincipal) HasPermission(code string) bool {
	_, ok := p.Permissions[code]
	return ok
}

type principalCtxKey struct{}

func PrincipalFromContext(ctx context.Context) (AuthPrincipal, bool) {
	p, ok := ctx.Value(principalCtxKey{}).(AuthPrincipal)
	return p, ok
}

// Guard enforces Bearer authentication and RBAC permission checks for module endpoints.
type Guard struct {
	verify            func(token string) (TokenClaims, error)
	permissionService PermissionService
	cache             *Cache
	autoProvisionOIDC bool
}

func NewGuard(
	verifier *JWTManager,
	permissionService PermissionService,
	cache *Cache,
	autoProvisionOIDC bool,
) *Guard {
	return &Guard{
		verify:            verifier.VerifyToken,
		permissionService: permissionService,
		cache:             cache,
		autoProvisionOIDC: autoProvisionOIDC,
	}
}

// RequirePermission wraps an http.HandlerFunc, returning 401 on missing/invalid Bearer token and 403 on missing RBAC permission.
func (g *Guard) RequirePermission(permission string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		authHeader := strings.TrimSpace(r.Header.Get("Authorization"))
		if !strings.HasPrefix(strings.ToLower(authHeader), "bearer ") {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		rawToken := strings.TrimSpace(authHeader[7:])
		claims, err := g.verify(rawToken)
		if err != nil {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		perms, ok, err := g.resolvePermissions(r.Context(), claims)
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if !ok {
			w.WriteHeader(http.StatusForbidden)
			return
		}

		if permission != "" && !perms.Has(permission) {
			w.WriteHeader(http.StatusForbidden)
			return
		}

		principal := AuthPrincipal{
			UserID:      perms.UserID,
			IdentityID:  claims.IdentityID,
			Email:       claims.Email,
			Permissions: perms.Permissions,
		}
		ctx := context.WithValue(r.Context(), principalCtxKey{}, principal)
		next(w, r.WithContext(ctx))
	}
}

func (g *Guard) resolvePermissions(ctx context.Context, claims TokenClaims) (UserPermissions, bool, error) {
	cacheKey := "auth:permissions:" + claims.IdentityID
	if cached, found := g.cache.Get(cacheKey); found {
		if up, ok := cached.(UserPermissions); ok {
			return up, true, nil
		}
	}

	res, err := g.permissionService.GetUserPermissions(ctx, claims.IdentityID)
	if err != nil {
		return UserPermissions{}, false, err
	}
	if res.IsFailure() && claims.IsOIDC && g.autoProvisionOIDC && claims.Email != "" {
		res, err = g.permissionService.GetOrProvisionExternalUser(ctx, ExternalIdentity{
			IdentityID: claims.IdentityID,
			Email:      claims.Email,
			FirstName:  claims.FirstName,
			LastName:   claims.LastName,
		})
		if err != nil {
			return UserPermissions{}, false, err
		}
	}
	if res.IsFailure() {
		return UserPermissions{}, false, nil
	}

	g.cache.Set(cacheKey, res.Value(), time.Minute)
	return res.Value(), true, nil
}

func CustomerScope(w http.ResponseWriter, r *http.Request, managePermission string) (*uuid.UUID, bool) {
	principal, ok := PrincipalFromContext(r.Context())
	if !ok {
		w.WriteHeader(http.StatusUnauthorized)
		return nil, false
	}
	if principal.HasPermission(managePermission) {
		return nil, true
	}
	return &principal.UserID, true
}
