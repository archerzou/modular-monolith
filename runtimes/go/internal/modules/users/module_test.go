package users_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users"
)

func testBus() eventbus.Bus {
	return eventbus.NewInMemoryBus(eventbus.NewSubscriptions(), eventbus.NewDispatcher(eventbus.Options{}, nil), nil)
}

var testOutbox = outbox.Options{MaxAttempts: 1}

var (
	testJWT = auth.NewJWTManager(common.Config{JwtSecretKey: strings.Repeat("k", 64), JwtExpirationInMinutes: 5, JwtIssuer: "test", JwtAudience: "test"})
	bearer  string
)

type allowPermissions struct{ uid uuid.UUID }

func (p allowPermissions) GetUserPermissions(context.Context, string) (domain.Result[auth.UserPermissions], error) {
	return domain.Success(auth.UserPermissions{UserID: p.uid, Permissions: map[string]struct{}{"users:read": {}, "users:modify": {}}}), nil
}

func (p allowPermissions) GetOrProvisionExternalUser(ctx context.Context, _ auth.ExternalIdentity) (domain.Result[auth.UserPermissions], error) {
	return p.GetUserPermissions(ctx, "")
}

// closedPool returns a pool whose every query fails, to drive the unexpected-error branches.
func closedPool(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool, err := pgxpool.New(context.Background(), "postgres://modular_monolith:modular_monolith@127.0.0.1:1/modular_monolith")
	if err != nil {
		t.Fatal(err)
	}
	pool.Close()
	return pool
}

type route struct{ method, path, body string }

func expectStatus(t *testing.T, mux *web.Router, status int, routes []route) {
	t.Helper()
	for _, r := range routes {
		req := httptest.NewRequest(r.method, r.path, strings.NewReader(r.body))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		if w.Code != status {
			t.Errorf("%s %s: expected %d, got %d (%s)", r.method, r.path, status, w.Code, w.Body.String())
		}
	}
}

func newGuard(uid uuid.UUID) *auth.Guard {
	token, err := testJWT.CreateToken(uid, uid.String(), "tester@example.com", nil)
	if err != nil {
		panic(err)
	}
	bearer = token
	return auth.NewGuard(testJWT, allowPermissions{uid}, auth.NewCache(), false)
}

func TestUsersEndpointsReturn500WhenTheDatabaseFails(t *testing.T) {
	uid := uuid.New()
	mod := users.New(closedPool(t), "Local", auth.NewArgon2idPasswordHasher(),
		auth.NewJWTManager(common.Config{JwtSecretKey: strings.Repeat("k", 64), JwtExpirationInMinutes: 5}),
		common.Clock(common.SystemClock), auth.NewCache(), testBus(), nil, testOutbox)
	mux := web.NewRouter()
	mod.MapEndpoints(mux, newGuard(uid), web.NewRateLimiter(1000, time.Minute))
	id := uid.String()
	expectStatus(t, mux, http.StatusInternalServerError, []route{
		{http.MethodPost, "/api/users/register", `{"email":"a@b.io","password":"Demo!Pass123","firstName":"A","lastName":"B"}`},
		{http.MethodPost, "/api/users/login", `{"email":"a@b.io","password":"Demo!Pass123"}`},
		{http.MethodGet, "/api/users/me", ""},
		{http.MethodGet, "/api/users", ""},
		{http.MethodPut, "/api/users/me/profile", `{"firstName":"A","lastName":"B"}`},
		{http.MethodPut, "/api/users/" + id + "/role", `{"roleName":"Admin"}`},
	})
	expectStatus(t, mux, http.StatusBadRequest, []route{
		{http.MethodPost, "/api/users/register", `{"email":"not-an-email"}`},
		{http.MethodPut, "/api/users/me/profile", `{"firstName":""}`},
	})
	if _, err := mod.PermissionService.GetUserPermissions(context.Background(), "id"); err == nil {
		t.Error("expected permission lookup to fail on a closed pool")
	}
	if _, err := mod.PermissionService.GetOrProvisionExternalUser(context.Background(), auth.ExternalIdentity{IdentityID: "ext", Email: "e@x.io"}); err == nil {
		t.Error("expected provisioning to fail on a closed pool")
	}
	if err := mod.SeedDemoUsers(context.Background(), []users.DemoUser{{Email: "a@b.io", Password: "Demo!Pass123", FirstName: "A", LastName: "B", Role: "Customer"}}); err == nil {
		t.Error("expected seeding to fail on a closed pool")
	}
}

// With a real, empty database every lookup misses: commands answer 404 and lists answer 200.
func TestUsersEndpointsAgainstAnEmptyDatabase(t *testing.T) {
	url := os.Getenv("APP_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool := isolatedDatabase(t, url)
	if err := users.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	uid := uuid.New()
	mod := users.New(pool, "Local", auth.NewArgon2idPasswordHasher(), auth.NewJWTManager(common.Config{JwtSecretKey: strings.Repeat("k", 64), JwtExpirationInMinutes: 5}), common.Clock(common.SystemClock), auth.NewCache(), testBus(), nil, testOutbox)
	mux := web.NewRouter()
	mod.MapEndpoints(mux, newGuard(uid), web.NewRateLimiter(1000, time.Minute))
	id := uuid.New().String()
	expectStatus(t, mux, http.StatusNotFound, []route{
		{http.MethodGet, "/api/users/me", ""},
		{http.MethodPut, "/api/users/me/profile", `{"firstName":"A","lastName":"B"}`},
		{http.MethodPut, "/api/users/" + id + "/role", `{"roleName":"Admin"}`},
	})
	expectStatus(t, mux, http.StatusOK, []route{
		{http.MethodGet, "/api/users", ""},
	})
}

// isolatedDatabase creates a throwaway database so this test never races the
// integration tests that reset the shared database's schemas.
func isolatedDatabase(t *testing.T, url string) *pgxpool.Pool {
	t.Helper()
	ctx := context.Background()
	admin, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	name := "modular_monolith_users_" + strings.ReplaceAll(uuid.NewString(), "-", "")
	if _, err := admin.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatal(err)
	}
	cfg, err := pgxpool.ParseConfig(url)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.Database = name
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		pool.Close()
		_, _ = admin.Exec(ctx, "DROP DATABASE IF EXISTS "+name+" WITH (FORCE)")
		admin.Close()
	})
	return pool
}
