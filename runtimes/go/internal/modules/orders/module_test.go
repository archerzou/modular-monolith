package orders_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders"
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
	return domain.Success(auth.UserPermissions{UserID: p.uid, Permissions: map[string]struct{}{"orders:read": {}, "orders:create": {}, "orders:manage": {}}}), nil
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

type noCatalog struct{}

func (noCatalog) GetActiveProductsByIDs(context.Context, []uuid.UUID) (map[uuid.UUID]catcontracts.ProductSnapshot, error) {
	return map[uuid.UUID]catcontracts.ProductSnapshot{}, nil
}

func TestOrdersEndpointsReturn500WhenTheDatabaseFails(t *testing.T) {
	uid := uuid.New()
	mod := orders.New(closedPool(t), noCatalog{}, common.Clock(common.SystemClock), testBus(), eventbus.NewSubscriptions(), nil, testOutbox)
	mux := web.NewRouter()
	mod.MapEndpoints(mux, newGuard(uid))
	id := uid.String()
	order := `{"shippingStreet":"1 Main","shippingCity":"Oslo","shippingCountry":"NO","shippingPostalCode":"0150","items":[{"productId":"` + id + `","quantity":1}]}`
	expectStatus(t, mux, http.StatusInternalServerError, []route{
		{http.MethodPost, "/api/orders", order},
		{http.MethodGet, "/api/orders", ""},
		{http.MethodGet, "/api/orders?mineOnly=true&page=2&pageSize=500&status=Confirmed", ""},
		{http.MethodGet, "/api/orders/overview", ""},
		{http.MethodGet, "/api/orders/" + id, ""},
		{http.MethodPost, "/api/orders/" + id + "/cancel", `{"reason":"changed my mind"}`},
	})
	expectStatus(t, mux, http.StatusBadRequest, []route{
		{http.MethodPost, "/api/orders", `{"items":[]}`},
		{http.MethodPost, "/api/orders", `{bad`},
		{http.MethodPost, "/api/orders/" + id + "/cancel", `{"reason":"` + strings.Repeat("x", 501) + `"}`},
	})
}

// With a real, empty database every lookup misses: commands answer 404 and lists answer 200.
func TestOrdersEndpointsAgainstAnEmptyDatabase(t *testing.T) {
	url := os.Getenv("APP_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool := isolatedDatabase(t, url)
	if err := orders.Migrate(ctx, pool); err != nil {
		t.Fatal(err)
	}
	uid := uuid.New()
	mod := orders.New(pool, noCatalog{}, common.Clock(common.SystemClock), testBus(), eventbus.NewSubscriptions(), nil, testOutbox)
	mux := web.NewRouter()
	mod.MapEndpoints(mux, newGuard(uid))
	id := uuid.New().String()
	expectStatus(t, mux, http.StatusNotFound, []route{
		{http.MethodGet, "/api/orders/" + id, ""},
		{http.MethodPost, "/api/orders/" + id + "/cancel", ""},
	})
	expectStatus(t, mux, http.StatusOK, []route{
		{http.MethodGet, "/api/orders/overview", ""},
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
	name := "modular_monolith_orders_" + strings.ReplaceAll(uuid.NewString(), "-", "")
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
