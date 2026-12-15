package auth

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/google/uuid"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type stubVerifier struct {
	claims TokenClaims
	err    error
}

func newStubGuard(v stubVerifier, svc PermissionService, cache *Cache, autoProvision bool) *Guard {
	return &Guard{
		verify:            func(string) (TokenClaims, error) { return v.claims, v.err },
		permissionService: svc,
		cache:             cache,
		autoProvisionOIDC: autoProvision,
	}
}

type stubPermSvc struct {
	getRes  domain.Result[UserPermissions]
	getErr  error
	provRes domain.Result[UserPermissions]
	provErr error
	provCnt int
}

func (s *stubPermSvc) GetUserPermissions(_ context.Context, _ string) (domain.Result[UserPermissions], error) {
	return s.getRes, s.getErr
}

func (s *stubPermSvc) GetOrProvisionExternalUser(_ context.Context, _ ExternalIdentity) (domain.Result[UserPermissions], error) {
	s.provCnt++
	return s.provRes, s.provErr
}

func TestGuardAuthRBACAndOIDCJIT(t *testing.T) {
	uid := uuid.New()
	cache := NewCache()
	perms := UserPermissions{
		UserID:      uid,
		Permissions: map[string]struct{}{"orders:read": {}},
	}

	// Missing Authorization header -> 401
	g := newStubGuard(stubVerifier{}, &stubPermSvc{}, cache, true)
	h := g.RequirePermission("orders:read", func(w http.ResponseWriter, r *http.Request) {
		p, ok := PrincipalFromContext(r.Context())
		if !ok || !p.HasPermission("orders:read") || p.HasPermission("orders:manage") {
			t.Fatal("unexpected principal in context")
		}
		w.WriteHeader(http.StatusOK)
	})

	w := httptest.NewRecorder()
	h(w, httptest.NewRequest(http.MethodGet, "/", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 missing header, got %d", w.Code)
	}

	// Verifier error -> 401
	gErr := newStubGuard(stubVerifier{err: errors.New("bad sig")}, &stubPermSvc{}, cache, true)
	w = httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Authorization", "Bearer bad")
	gErr.RequirePermission("orders:read", func(w http.ResponseWriter, _ *http.Request) {})(w, req)
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 invalid token, got %d", w.Code)
	}

	// Permission service infrastructure error -> 500
	g500 := newStubGuard(stubVerifier{claims: TokenClaims{IdentityID: "id-500"}},
		&stubPermSvc{getErr: errors.New("db down")},
		NewCache(),
		true,
	)
	w = httptest.NewRecorder()
	g500.RequirePermission("orders:read", func(w http.ResponseWriter, _ *http.Request) {})(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on permSvc error, got %d", w.Code)
	}

	// Missing permissions (non-OIDC) -> 403
	g403 := newStubGuard(stubVerifier{claims: TokenClaims{IdentityID: "id-missing"}},
		&stubPermSvc{getRes: domain.Failure[UserPermissions](domain.NewNotFound("NF", "nf"))},
		NewCache(),
		false,
	)
	w = httptest.NewRecorder()
	g403.RequirePermission("orders:read", func(w http.ResponseWriter, _ *http.Request) {})(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when user has no permissions, got %d", w.Code)
	}

	// OIDC JIT error -> 500
	gOidcErr := newStubGuard(stubVerifier{claims: TokenClaims{IdentityID: "oidc-err", Email: "e@example.com", IsOIDC: true}},
		&stubPermSvc{
			getRes:  domain.Failure[UserPermissions](domain.NewNotFound("NF", "nf")),
			provErr: errors.New("jit db error"),
		},
		NewCache(),
		true,
	)
	w = httptest.NewRecorder()
	gOidcErr.RequirePermission("orders:read", func(w http.ResponseWriter, _ *http.Request) {})(w, req)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 on OIDC JIT error, got %d", w.Code)
	}

	// OIDC JIT success -> 200, then second call hits cache, then insufficient perm -> 403
	permSvc := &stubPermSvc{
		getRes:  domain.Failure[UserPermissions](domain.NewNotFound("NF", "nf")),
		provRes: domain.Success(perms),
	}
	oidcCache := NewCache()
	gOidc := newStubGuard(stubVerifier{claims: TokenClaims{IdentityID: "oidc-1", Email: "oidc@example.com", IsOIDC: true, FirstName: "O", LastName: "U"}},
		permSvc,
		oidcCache,
		true,
	)
	w = httptest.NewRecorder()
	gOidc.RequirePermission("orders:read", func(w http.ResponseWriter, r *http.Request) {
		p, ok := PrincipalFromContext(r.Context())
		if !ok || p.UserID != uid || !p.HasPermission("orders:read") {
			t.Fatal("missing or invalid principal")
		}
		w.WriteHeader(http.StatusOK)
	})(w, req)
	if w.Code != http.StatusOK || permSvc.provCnt != 1 {
		t.Fatalf("expected 200 with 1 JIT provision, got code=%d cnt=%d", w.Code, permSvc.provCnt)
	}

	// Second request hits cache (provCnt stays 1)
	w = httptest.NewRecorder()
	gOidc.RequirePermission("orders:read", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })(w, req)
	if w.Code != http.StatusOK || permSvc.provCnt != 1 {
		t.Fatalf("expected cached hit, got code=%d cnt=%d", w.Code, permSvc.provCnt)
	}

	// Missing required permission -> 403
	w = httptest.NewRecorder()
	gOidc.RequirePermission("orders:manage", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })(w, req)
	if w.Code != http.StatusForbidden {
		t.Fatalf("expected 403 missing permission, got %d", w.Code)
	}
}
