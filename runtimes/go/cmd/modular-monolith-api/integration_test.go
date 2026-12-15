package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	catfeatures "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/features"
	invcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	invfeatures "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/features"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
	ordfeatures "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/features"
	shpfeatures "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/features"
	usersfeatures "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/features"
)

func resetAllSchemas(t *testing.T, ctx context.Context, pool *pgxpool.Pool) {
	t.Helper()
	for _, sc := range []string{"users", "catalog", "inventory", "orders", "shipments"} {
		if _, err := pool.Exec(ctx, "DROP SCHEMA IF EXISTS "+sc+" CASCADE"); err != nil {
			t.Fatalf("failed to drop schema %s: %v", sc, err)
		}
	}
}

func baseTestConfig(dbURL string) common.Config {
	return common.Config{
		Port:                        "8080",
		DatabaseURL:                 dbURL,
		ApplyMigrationsOnStartup:    true,
		SeedDemoData:                true,
		AuthMode:                    "LocalJwt",
		JwtIssuer:                   "modular-monolith-api",
		JwtAudience:                 "modular-monolith-web",
		JwtSecretKey:                "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!",
		JwtExpirationInMinutes:      60,
		EventBusChannelCapacity:     256,
		EventBusMaxDeliveryAttempts: 2,
		EventBusInitialRetryDelayMs: 5,
		EventBusConsumerConcurrency: 4,
		EventBusTransport:           common.FirstNonEmpty(os.Getenv("APP_TEST_EVENT_BUS"), "InMemory"),
		RabbitMQURL:                 common.FirstNonEmpty(os.Getenv("APP_TEST_RABBITMQ_URL"), "amqp://guest:guest@localhost:5672/"),
		RabbitMQExchange:            "integration-events",
		OutboxMaxAttempts:           10,
		OutboxRetryDelaySeconds:     0,
		OutboxWorkers:               4,
		AuthRateLimitPermits:        10000,
		AuthRateLimitWindowSeconds:  60,
		CorsAllowedOrigins:          []string{"http://localhost:3000"},
		OtelServiceName:             "ModularMonolith.Go.Test",
	}
}

func flushAllOutboxesAndBus(t *testing.T, ctx context.Context, app *App) {
	t.Helper()
	for i := 0; i < 6; i++ {
		_ = app.Users.Outbox.ProcessPending(ctx)
		_ = app.Catalog.Outbox.ProcessPending(ctx)
		_ = app.Inventory.Outbox.ProcessPending(ctx)
		_ = app.Orders.Outbox.ProcessPending(ctx)
		_ = app.Shipments.Outbox.ProcessPending(ctx)
		if !app.Diagnostics.WaitForIdle(ctx, 3*time.Second) {
			t.Fatal("timed out waiting for event bus idle")
		}
	}
}

// stockProduct counts opening stock in for a freshly provisioned product (products start empty).
func stockProduct(t *testing.T, handler http.Handler, token, productID string, quantity, reorderThreshold int) {
	t.Helper()
	rec := doJSON(t, handler, http.MethodPut, "/api/inventory/stock/"+productID+"/adjust", token, map[string]any{
		"quantityDelta": quantity, "reorderThreshold": reorderThreshold, "reason": "Opening stock count",
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("opening stock for %s failed: %d %s", productID, rec.Code, rec.Body.String())
	}
}

func doJSON(t *testing.T, handler http.Handler, method, path, token string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var r io.Reader
	if body != nil {
		switch v := body.(type) {
		case string:
			r = strings.NewReader(v)
		default:
			b, err := json.Marshal(v)
			if err != nil {
				t.Fatalf("marshal body failed: %v", err)
			}
			r = bytes.NewReader(b)
		}
	}
	req := httptest.NewRequest(method, path, r)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func loginAs(t *testing.T, handler http.Handler, email, password string) usersfeatures.AuthTokenResponse {
	t.Helper()
	rec := doJSON(t, handler, http.MethodPost, "/api/users/login", "", map[string]string{
		"email":    email,
		"password": password,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("login(%s) expected 200, got %d: %s", email, rec.Code, rec.Body.String())
	}
	var resp usersfeatures.AuthTokenResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode login response failed: %v", err)
	}
	return resp
}

func waitUntil(t *testing.T, timeout time.Duration, check func() bool, desc string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if check() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for: %s", desc)
}

func TestConnectPoolWithRetryCancelAndTimeout(t *testing.T) {
	// Immediate cancel
	cancelledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := connectPoolWithRetry(cancelledCtx, "postgres://modular_monolith:bad@127.0.0.1:1/modular_monolith?sslmode=disable", 2*time.Second); err == nil {
		t.Fatal("expected connectPoolWithRetry to fail on cancelled context")
	}

	// Zero timeout deadline exceeded
	if _, err := connectPoolWithRetry(context.Background(), "postgres://modular_monolith:bad@127.0.0.1:1/modular_monolith?sslmode=disable", 1*time.Nanosecond); err == nil {
		t.Fatal("expected connectPoolWithRetry to fail on expired deadline")
	}

	dbURL := os.Getenv("APP_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}
	pool, err := connectPoolWithRetry(context.Background(), dbURL, 5*time.Second)
	if err != nil {
		t.Fatalf("connectPoolWithRetry failed against live postgres: %v", err)
	}
	pool.Close()
}

func TestEndToEndModularMonolithPostgresIntegration(t *testing.T) {
	dbURL := os.Getenv("APP_TEST_DATABASE_URL")
	if dbURL == "" {
		t.Skip("APP_TEST_DATABASE_URL not set")
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	pool, err := connectPoolWithRetry(ctx, dbURL, 10*time.Second)
	if err != nil {
		t.Fatalf("connectPoolWithRetry failed: %v", err)
	}
	defer pool.Close()

	resetAllSchemas(t, ctx, pool)

	cfg := baseTestConfig(dbURL)
	app, err := newApp(ctx, pool, cfg)
	if err != nil {
		t.Fatalf("newApp failed: %v", err)
	}

	// Re-running migrations and seedDemoWorkspace must be idempotent.
	if err := applyMigrations(ctx, pool); err != nil {
		t.Fatalf("idempotent applyMigrations failed: %v", err)
	}
	if err := seedDemoWorkspace(ctx, app.Users, app.Catalog, app.Diagnostics); err != nil {
		t.Fatalf("idempotent seedDemoWorkspace failed: %v", err)
	}
	flushAllOutboxesAndBus(t, ctx, app)

	// 1. System endpoints, CORS, OpenAPI, Health & Readiness
	t.Run("SystemEndpointsAndCORS", func(t *testing.T) {
		rec := doJSON(t, app.Handler, http.MethodGet, "/health", "", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("/health expected 200, got %d", rec.Code)
		}

		rec = doJSON(t, app.Handler, http.MethodGet, "/ready", "", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("/ready expected 200, got %d: %s", rec.Code, rec.Body.String())
		}

		rec = doJSON(t, app.Handler, http.MethodGet, "/api/system/architecture", "", nil)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Modular Monolith") {
			t.Fatalf("/api/system/architecture failed: %d %s", rec.Code, rec.Body.String())
		}

		rec = doJSON(t, app.Handler, http.MethodGet, "/api/system/demo-personas", "", nil)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "admin@example.com") {
			t.Fatalf("/api/system/demo-personas failed: %d", rec.Code)
		}

		rec = doJSON(t, app.Handler, http.MethodGet, "/openapi/v1.json", "", nil)
		if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"openapi":"3.0.3"`) {
			t.Fatalf("/openapi/v1.json failed: %d", rec.Code)
		}

		optReq := httptest.NewRequest(http.MethodOptions, "/api/catalog/products", nil)
		optReq.Header.Set("Origin", "http://localhost:3000")
		optRec := httptest.NewRecorder()
		app.Handler.ServeHTTP(optRec, optReq)
		if optRec.Code != http.StatusNoContent || optRec.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
			t.Fatalf("CORS preflight failed: %d", optRec.Code)
		}
	})

	adminAuth := loginAs(t, app.Handler, "admin@example.com", "Demo!Admin123")
	catalogAuth := loginAs(t, app.Handler, "catalog@example.com", "Demo!Catalog123")
	warehouseAuth := loginAs(t, app.Handler, "warehouse@example.com", "Demo!Warehouse123")
	buyerAuth := loginAs(t, app.Handler, "buyer@example.com", "Demo!Buyer123")

	// 2. Dead-letter replay endpoint (401, 403, 400, 404, 204)
	t.Run("DeadLetterReplayEndpoint", func(t *testing.T) {
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/system/event-bus/dead-letters/"+uuid.New().String()+"/replay", "", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/system/event-bus/dead-letters/"+uuid.New().String()+"/replay", buyerAuth.AccessToken, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for buyer, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/system/event-bus/dead-letters/not-uuid/replay", adminAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 invalid uuid, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/system/event-bus/dead-letters/"+uuid.New().String()+"/replay", adminAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown dead letter, got %d", rec.Code)
		}

		// Create an isolated bus with a dead-lettered event and test 204 replay through mapSystemEndpoints
		dlCtx, dlCancel := context.WithCancel(ctx)
		defer dlCancel()
		dlSubs := eventbus.NewSubscriptions()
		var failOnce atomic.Bool
		failOnce.Store(true)
		eventbus.Subscribe(dlSubs, "test.dl", "H", func(_ context.Context, _ stubEvt) error {
			if failOnce.Load() {
				return errors.New("boom")
			}
			return nil
		})
		dlDispatcher := eventbus.NewDispatcher(eventbus.Options{ChannelCapacity: 16, MaxDeliveryAttempts: 1, InitialRetryDelayMs: 1}, nil)
		dlBus := eventbus.NewInMemoryBus(dlSubs, dlDispatcher, nil)
		dlDiagnostics := eventbus.NewDiagnostics(dlBus, dlSubs, dlDispatcher)
		dlBus.Start(dlCtx)
		_ = dlBus.Publish(dlCtx, stubEvt{id: uuid.New(), ts: time.Now().UTC()})
		dlDiagnostics.WaitForIdle(dlCtx, 2*time.Second)

		deadLetters := dlDiagnostics.DeadLetters()
		if len(deadLetters) != 1 {
			t.Fatalf("expected 1 dead letter, got %d", len(deadLetters))
		}
		failOnce.Store(false)

		dlRouter := web.NewRouter()
		mapSystemEndpoints(dlRouter, pool, cfg, app.Tracer, dlBus, dlDiagnostics, app.Guard)
		if rec := doJSON(t, dlRouter, http.MethodGet, "/api/system/event-bus/dead-letters", adminAuth.AccessToken, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "boom") {
			t.Fatalf("expected the dead-letter list, got %d: %s", rec.Code, rec.Body.String())
		}
		if rec := doJSON(t, dlRouter, http.MethodPost, "/api/system/event-bus/dead-letters/"+deadLetters[0].ID.String()+"/replay", warehouseAuth.AccessToken, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("replay needs system:manage, got %d", rec.Code)
		}
		rec := doJSON(t, dlRouter, http.MethodPost, "/api/system/event-bus/dead-letters/"+deadLetters[0].ID.String()+"/replay", adminAuth.AccessToken, nil)
		if rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 dead-letter replay, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	// 3. Users module: register, login, me, list, profile update -> orders customer sync, role change + cache invalidation
	t.Run("UsersLifecycleAndRBAC", func(t *testing.T) {
		// Validation & malformed JSON
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 malformed JSON, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
			"email": "invalid", "password": "123", "firstName": "", "lastName": "",
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 validation, got %d", rec.Code)
		}

		// Register new customer
		rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
			"email": "newbuyer@example.com", "password": "Demo!NewBuyer1", "firstName": "Ada", "lastName": "Lovelace",
		})
		if rec.Code != http.StatusCreated {
			t.Fatalf("expected 201 register, got %d: %s", rec.Code, rec.Body.String())
		}
		var regBody map[string]string
		_ = json.Unmarshal(rec.Body.Bytes(), &regBody)
		newUserID := regBody["userId"]

		// Duplicate email -> 409
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
			"email": "newbuyer@example.com", "password": "Demo!NewBuyer1", "firstName": "Ada", "lastName": "Lovelace",
		}); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 duplicate email, got %d", rec.Code)
		}

		// Login validation & bad credentials
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/login", "", "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 login bad json, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/users/login", "", map[string]string{
			"email": "newbuyer@example.com", "password": "WrongPassword!99",
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 invalid credentials, got %d", rec.Code)
		}

		newAuth := loginAs(t, app.Handler, "newbuyer@example.com", "Demo!NewBuyer1")

		// GET /api/users/me
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/users/me", "", nil); rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 unauthenticated /me, got %d", rec.Code)
		}
		meRec := doJSON(t, app.Handler, http.MethodGet, "/api/users/me", newAuth.AccessToken, nil)
		if meRec.Code != http.StatusOK || !strings.Contains(meRec.Body.String(), "newbuyer@example.com") {
			t.Fatalf("GET /api/users/me failed: %d %s", meRec.Code, meRec.Body.String())
		}

		// GET /api/users (buyer 403, admin 200)
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/users", newAuth.AccessToken, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for customer listing users, got %d", rec.Code)
		}
		listRec := doJSON(t, app.Handler, http.MethodGet, "/api/users", adminAuth.AccessToken, nil)
		if listRec.Code != http.StatusOK {
			t.Fatalf("GET /api/users failed: %d", listRec.Code)
		}

		flushAllOutboxesAndBus(t, ctx, app)

		// PUT /api/users/me/profile (bad json, validation, valid update -> propagates to orders.customers)
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/me/profile", newAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 profile bad json, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/me/profile", newAuth.AccessToken, map[string]string{
			"firstName": "", "lastName": "",
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 profile validation, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/me/profile", newAuth.AccessToken, map[string]string{
			"firstName": "Augusta", "lastName": "King",
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 profile update, got %d: %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)
		// The profile-updated event carries the user's email, and Orders keeps its name and timestamp.
		var eventEmail, eventOccurredOn, customerEmail, customerName string
		var profileUpdatedAt time.Time
		if err := pool.QueryRow(ctx, `
			SELECT m.content->>'email', m.content->>'occurredOnUtc', c.email, c.first_name || ' ' || c.last_name, c.profile_updated_at_utc
			FROM orders.inbox_messages m
			JOIN orders.customers c ON c.id = (m.content->>'userId')::uuid
			WHERE m.type = 'user-profile-updated' AND m.content->>'userId' = $1`, newUserID).
			Scan(&eventEmail, &eventOccurredOn, &customerEmail, &customerName, &profileUpdatedAt); err != nil {
			t.Fatalf("read the profile-updated event and its customer: %v", err)
		}
		occurredOn, err := time.Parse(time.RFC3339Nano, eventOccurredOn)
		if err != nil || !profileUpdatedAt.Equal(occurredOn.Truncate(time.Microsecond)) {
			t.Fatalf("expected the customer's profile timestamp to be the event's %q, got %s: %v", eventOccurredOn, profileUpdatedAt, err)
		}
		if eventEmail != "newbuyer@example.com" || customerEmail != "newbuyer@example.com" || customerName != "Augusta King" {
			t.Fatalf("expected the event email and the updated customer, got %q / %q / %q", eventEmail, customerEmail, customerName)
		}

		// PUT /api/users/{id}/role (bad uuid, bad json, invalid role, not found, valid role change)
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/bad-id/role", adminAuth.AccessToken, map[string]string{"roleName": "Admin"}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad uuid, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/"+newUserID+"/role", adminAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/"+newUserID+"/role", adminAuth.AccessToken, map[string]string{"roleName": "SuperGod"}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 invalid role, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/"+uuid.New().String()+"/role", adminAuth.AccessToken, map[string]string{"roleName": "CatalogManager"}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown user, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/users/"+newUserID+"/role", adminAuth.AccessToken, map[string]string{"roleName": "CatalogManager"}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 role change, got %d: %s", rec.Code, rec.Body.String())
		}
		// Cache was invalidated so user can now access catalog:modify!
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", newAuth.AccessToken, map[string]any{
			"slug": "promoted-cat", "name": "Promoted Category", "description": "Created after RBAC role promotion",
		}); rec.Code != http.StatusCreated {
			t.Fatalf("expected 201 after role promotion & cache eviction, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	// 4. Catalog + Inventory provisioning + price update + discontinue + PublicAPI
	var customCategoryID string
	var customProductID string
	var eurProductID string

	t.Run("CatalogAndInventoryLifecycle", func(t *testing.T) {
		// Categories list & create error paths
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/catalog/categories", "", nil); rec.Code != http.StatusOK {
			t.Fatalf("GET categories failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", buyerAuth.AccessToken, map[string]string{"slug": "x", "name": "X"}); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 for buyer creating category, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", catalogAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", catalogAuth.AccessToken, map[string]string{"slug": "bad slug!", "name": ""}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 validation, got %d", rec.Code)
		}

		desc := "Rack power distribution"
		catRec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", catalogAuth.AccessToken, map[string]any{
			"slug": "power-units", "name": "Power Distribution", "description": desc,
		})
		if catRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 create category, got %d: %s", catRec.Code, catRec.Body.String())
		}
		var catOut map[string]string
		_ = json.Unmarshal(catRec.Body.Bytes(), &catOut)
		customCategoryID = catOut["categoryId"]

		// Duplicate slug -> 409
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", catalogAuth.AccessToken, map[string]any{
			"slug": "power-units", "name": "Dup",
		}); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 duplicate slug, got %d", rec.Code)
		}

		// Create draft product + error paths
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json product, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId": uuid.New().String(), "sku": "PDU-MISSING-CAT", "name": "P", "unitPrice": 100, "currency": "USD", "weightGrams": 100,
		}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 missing category, got %d", rec.Code)
		}

		draftRec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId":         customCategoryID,
			"sku":                "PDU-30A-01",
			"name":               "Managed PDU 30A",
			"description":        "Metered rack PDU",
			"unitPrice":          550.00,
			"currency":           "USD",
			"weightGrams":        2400,
			"publishImmediately": false,
		})
		if draftRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 create draft product, got %d: %s", draftRec.Code, draftRec.Body.String())
		}
		var prodOut map[string]string
		_ = json.Unmarshal(draftRec.Body.Bytes(), &prodOut)
		customProductID = prodOut["productId"]

		// Duplicate SKU -> 409
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId": customCategoryID, "sku": "PDU-30A-01", "name": "Dup", "unitPrice": 550.00, "currency": "USD", "weightGrams": 1000,
		}); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 duplicate SKU, got %d", rec.Code)
		}

		// Create an active EUR product for mixed-currency order testing
		eurRec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId":         customCategoryID,
			"sku":                "PDU-EUR-01",
			"name":               "EU Managed PDU",
			"unitPrice":          490.00,
			"currency":           "EUR",
			"weightGrams":        2200,
			"publishImmediately": true,
		})
		if eurRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 EUR product, got %d: %s", eurRec.Code, eurRec.Body.String())
		}
		var eurOut map[string]string
		_ = json.Unmarshal(eurRec.Body.Bytes(), &eurOut)
		eurProductID = eurOut["productId"]

		// Search products with filters + Get by ID
		srchRec := doJSON(t, app.Handler, http.MethodGet, "/api/catalog/products?search=PDU&categoryId="+customCategoryID+"&status=Draft&page=1&pageSize=10", "", nil)
		if srchRec.Code != http.StatusOK {
			t.Fatalf("search products failed: %d", srchRec.Code)
		}
		var pagedProds domain.PagedList[catfeatures.ProductResponse]
		_ = json.Unmarshal(srchRec.Body.Bytes(), &pagedProds)
		if pagedProds.TotalCount != 1 {
			t.Fatalf("expected 1 draft PDU product, got %d", pagedProds.TotalCount)
		}

		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/catalog/products/bad-uuid", "", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad uuid, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/catalog/products/"+uuid.New().String(), "", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown product, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/catalog/products/"+customProductID, "", nil); rec.Code != http.StatusOK {
			t.Fatalf("expected 200 get product, got %d", rec.Code)
		}

		// Update details & update price & publish
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/bad-id", catalogAuth.AccessToken, map[string]any{"name": "X", "weightGrams": 1}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id update details, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+customProductID, catalogAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json update details, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+customProductID, catalogAuth.AccessToken, map[string]any{
			"name": "Managed PDU 30A Rev2", "description": "Updated", "weightGrams": 2500,
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 update details, got %d: %s", rec.Code, rec.Body.String())
		}

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products/bad-id/publish", catalogAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id publish, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products/"+customProductID+"/publish", catalogAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 publish, got %d: %s", rec.Code, rec.Body.String())
		}
		// Publishing again -> 409
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products/"+customProductID+"/publish", catalogAuth.AccessToken, nil); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 double publish, got %d", rec.Code)
		}

		// Update price on active product -> emits ProductPriceUpdatedDomainEvent
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/bad-id/price", catalogAuth.AccessToken, map[string]any{"unitPrice": 600}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id price, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+customProductID+"/price", catalogAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json price, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+customProductID+"/price", catalogAuth.AccessToken, map[string]any{
			"unitPrice": 575.00,
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 update price, got %d: %s", rec.Code, rec.Body.String())
		}

		flushAllOutboxesAndBus(t, ctx, app)

		// Verify PublicAPI with empty slice & active IDs
		emptySnaps, err := app.Catalog.PublicAPI.GetActiveProductsByIDs(ctx, nil)
		if err != nil || len(emptySnaps) != 0 {
			t.Fatalf("PublicAPI(nil) failed: %v %+v", err, emptySnaps)
		}
		pidUUID := uuid.MustParse(customProductID)
		snaps, err := app.Catalog.PublicAPI.GetActiveProductsByIDs(ctx, []uuid.UUID{pidUUID})
		if err != nil || len(snaps) != 1 || !snaps[pidUUID].UnitPrice.Equal(domain.MustMoney("575.00")) {
			t.Fatalf("PublicAPI active snapshot mismatch: err=%v snaps=%+v", err, snaps)
		}

		// Inventory provisioned the stock item via Outbox -> EventBus -> Inbox, empty; the warehouse counts it in.
		stockProduct(t, app.Handler, warehouseAuth.AccessToken, customProductID, 10, 3)
		stockRec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock/"+customProductID, "", nil)
		if stockRec.Code != http.StatusOK {
			t.Fatalf("expected provisioned stock item 200, got %d: %s", stockRec.Code, stockRec.Body.String())
		}
		var stockItem invfeatures.StockItemResponse
		_ = json.Unmarshal(stockRec.Body.Bytes(), &stockItem)
		if stockItem.QuantityOnHand != 10 {
			t.Fatalf("expected 10 onHand, got %d", stockItem.QuantityOnHand)
		}

		// Inventory endpoints: list, lowStockOnly, restock, adjust (triggering low stock alert), movements
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock?lowStockOnly=true", "", nil); rec.Code != http.StatusOK {
			t.Fatalf("GET stock lowStockOnly failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock/bad-id", "", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad stock id, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock/"+uuid.New().String(), "", nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown stock, got %d", rec.Code)
		}

		// Restock
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/"+customProductID+"/restock", buyerAuth.AccessToken, map[string]any{"quantity": 5}); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403 buyer restock, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/bad-id/restock", warehouseAuth.AccessToken, map[string]any{"quantity": 5}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id restock, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/"+customProductID+"/restock", warehouseAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json restock, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/"+customProductID+"/restock", warehouseAuth.AccessToken, map[string]any{
			"quantity": 5, "reference": "PO-99",
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 restock, got %d: %s", rec.Code, rec.Body.String())
		}

		// Adjust down to reorder threshold (triggers LowStockDetectedDomainEvent -> Outbox)
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/inventory/stock/bad-id/adjust", warehouseAuth.AccessToken, map[string]any{"quantityDelta": -1, "reason": "x"}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id adjust, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/inventory/stock/"+customProductID+"/adjust", warehouseAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json adjust, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/inventory/stock/"+customProductID+"/adjust", warehouseAuth.AccessToken, map[string]any{
			"quantityDelta": -999, "reason": "too low",
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 negative stock adjust, got %d", rec.Code)
		}
		rt := 4
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/inventory/stock/"+customProductID+"/adjust", warehouseAuth.AccessToken, map[string]any{
			"quantityDelta": -12, "reorderThreshold": rt, "reason": "Cycle count recount",
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 adjust, got %d: %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)
		// Restock back up to 15 for subsequent order tests
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/"+customProductID+"/restock", warehouseAuth.AccessToken, map[string]any{
			"quantity": 12, "reference": "Replenish",
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 replenish, got %d", rec.Code)
		}

		// Movements endpoint
		movRec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/movements?productId="+customProductID+"&limit=20", warehouseAuth.AccessToken, nil)
		if movRec.Code != http.StatusOK {
			t.Fatalf("GET movements failed: %d", movRec.Code)
		}
		var movs []invfeatures.StockMovementResponse
		_ = json.Unmarshal(movRec.Body.Bytes(), &movs)
		if len(movs) < 3 {
			t.Fatalf("expected >= 3 movements, got %d", len(movs))
		}

		// Discontinue EUR product -> marks stock discontinued via Outbox -> EventBus -> Inbox
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products/bad-id/discontinue", catalogAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id discontinue, got %d", rec.Code)
		}
		// Create a throwaway active product to test discontinue -> inventory discontinued -> restock fails
		discProdRec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId": customCategoryID, "sku": "DISC-SKU-01", "name": "Discontinue Me",
			"unitPrice": 100.0, "currency": "USD", "weightGrams": 500, "publishImmediately": true,
		})
		var discOut map[string]string
		_ = json.Unmarshal(discProdRec.Body.Bytes(), &discOut)
		discProdID := discOut["productId"]
		flushAllOutboxesAndBus(t, ctx, app)
		stockProduct(t, app.Handler, warehouseAuth.AccessToken, discProdID, 2, 5)

		testSupplierReceiving(t, app.Handler, warehouseAuth.AccessToken, buyerAuth.AccessToken, discProdID)

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products/"+discProdID+"/discontinue", catalogAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 discontinue, got %d", rec.Code)
		}
		flushAllOutboxesAndBus(t, ctx, app)
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/inventory/stock/"+discProdID+"/restock", warehouseAuth.AccessToken, map[string]any{
			"quantity": 5, "reference": "ShouldFail",
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 restocking discontinued stock, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("FailedOutboxRowIsRetriedAndEarlyCancellation", func(t *testing.T) {
		eventID, orderID := uuid.New(), uuid.New()
		_, err := pool.Exec(ctx, `
            INSERT INTO orders.outbox_messages (id,type,content,occurred_on_utc,error,attempt_count,next_attempt_on_utc)
            VALUES ($1,'OrderCancelledDomainEvent.v1',
                    jsonb_build_object('id',$1::uuid,'occurredOnUtc',now(),'orderId',$2::uuid,'orderNumber','RECOVERY','reason','Cancelled'),
                    now(),'Failed dispatch',1,now() - interval '1 second')
            `, eventID, orderID)
		if err != nil {
			t.Fatal(err)
		}
		// Only "<Name>.v1" types are dispatched: an old namespaced type is a failure, not an alias.
		legacyID := uuid.New()
		if _, err := pool.Exec(ctx, `
            INSERT INTO orders.outbox_messages (id,type,content,occurred_on_utc)
            VALUES ($1,'io.modularmonolith.modules.orders.domain.orders.OrderCancelledDomainEvent','{}',now())`, legacyID); err != nil {
			t.Fatal(err)
		}
		_ = app.Orders.Outbox.ProcessPending(ctx)
		// A background worker may have claimed the row first (the call above then skips it), so its
		// failure can still be uncommitted here.
		waitUntil(t, 10*time.Second, func() bool {
			var legacyError string
			err := pool.QueryRow(ctx, `SELECT coalesce(error,'') FROM orders.outbox_messages WHERE id=$1 AND processed_on_utc IS NULL`, legacyID).Scan(&legacyError)
			return err == nil && strings.Contains(legacyError, "unsupported outbox event type")
		}, "the namespaced type to stay unprocessed with its error")
		waitUntil(t, 10*time.Second, func() bool {
			var delivered bool
			err := pool.QueryRow(ctx, `
               SELECT processed_on_utc IS NOT NULL AND error IS NULL
                 AND EXISTS (SELECT 1 FROM inventory.inbox_message_consumers WHERE inbox_message_id=$1)
                 AND EXISTS (SELECT 1 FROM shipments.inbox_message_consumers WHERE inbox_message_id=$1)
               FROM orders.outbox_messages WHERE id=$1 `, eventID).Scan(&delivered)
			return err == nil && delivered
		}, "consumer commits before outbox completion")
		if err = app.Bus.Publish(ctx, ordcontracts.OrderPlacedIntegrationEvent{ID: uuid.New(), OccurredAtUTC: time.Now().UTC(), OrderID: orderID}); err != nil {
			t.Fatal(err)
		}
		if err = app.Bus.Publish(ctx, invcontracts.OrderStockReservedIntegrationEvent{ID: uuid.New(), OccurredAtUTC: time.Now().UTC(), OrderID: orderID}); err != nil {
			t.Fatal(err)
		}
		var count int
		err = pool.QueryRow(ctx, ` SELECT (SELECT count(*) FROM inventory.stock_reservations WHERE order_id=$1)
                                          + (SELECT count(*) FROM shipments.shipments WHERE order_id=$1) `, orderID).Scan(&count)
		if err != nil || count != 0 {
			t.Fatalf("late reservation or shipment created: count=%d, err=%v", count, err)
		}
	})

	// 5. Orders & Shipments Sagas (Happy Path -> Delivery, Stock Shortage Compensation, Order Cancellation, Concurrent FOR UPDATE)
	t.Run("OrdersAndShipmentsSagas", func(t *testing.T) {
		// Error paths for PlaceOrder
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json place order, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "", "items": []any{},
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 validation place order, got %d", rec.Code)
		}
		// Unavailable product
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": []map[string]any{{"productId": uuid.New().String(), "quantity": 1}},
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 unavailable product, got %d", rec.Code)
		}
		// Mixed currencies
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": []map[string]any{
				{"productId": customProductID, "quantity": 1},
				{"productId": eurProductID, "quantity": 1},
			},
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 mixed currencies, got %d: %s", rec.Code, rec.Body.String())
		}

		// Happy path order (with duplicate product lines consolidated) -> Confirm -> Shipment Pick -> Pack -> Dispatch -> Deliver
		ordRec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"recipientName":      "Ops Dock A",
			"shippingStreet":     "100 Server Way",
			"shippingCity":       "Austin",
			"shippingCountry":    "USA",
			"shippingPostalCode": "78701",
			"items": []map[string]any{
				{"productId": customProductID, "quantity": 2},
				{"productId": customProductID, "quantity": 1},
			},
		})
		if ordRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 place order, got %d: %s", ordRec.Code, ordRec.Body.String())
		}
		var ordOut map[string]string
		_ = json.Unmarshal(ordRec.Body.Bytes(), &ordOut)
		happyOrderID := ordOut["orderId"]

		flushAllOutboxesAndBus(t, ctx, app)

		// Wait until Order is Confirmed
		var orderDetail ordfeatures.OrderResponse
		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+happyOrderID, buyerAuth.AccessToken, nil)
			if r.Code != http.StatusOK {
				return false
			}
			_ = json.Unmarshal(r.Body.Bytes(), &orderDetail)
			return orderDetail.Status == "Confirmed"
		}, "order Confirmed")
		if len(orderDetail.Items) != 1 || orderDetail.Items[0].Quantity != 3 {
			t.Fatalf("expected consolidated quantity 3, got %+v", orderDetail.Items)
		}

		// Find shipment created for happyOrderID
		shpListRec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments?status=Pending", warehouseAuth.AccessToken, nil)
		if shpListRec.Code != http.StatusOK {
			t.Fatalf("GET shipments failed: %d", shpListRec.Code)
		}
		var shps domain.PagedList[shpfeatures.ShipmentResponse]
		_ = json.Unmarshal(shpListRec.Body.Bytes(), &shps)
		var happyShipmentID string
		for _, s := range shps.Items {
			if s.OrderID == happyOrderID {
				if s.RecipientName != "Ops Dock A" {
					t.Fatalf("expected separately selected recipient, got %s", s.RecipientName)
				}
				happyShipmentID = s.ID
				break
			}
		}
		if happyShipmentID == "" {
			t.Fatalf("expected Pending shipment for order %s", happyOrderID)
		}

		foreignEmail := "foreign-buyer@example.test"
		registration := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
			"email": foreignEmail, "password": "OwnerCheck123!", "firstName": "Foreign", "lastName": "Buyer",
		})
		if registration.Code != http.StatusCreated {
			t.Fatal(registration.Body.String())
		}
		other := loginAs(t, app.Handler, foreignEmail, "OwnerCheck123!")
		for _, route := range []string{"/api/orders/" + happyOrderID, "/api/shipments/" + happyShipmentID} {
			if rec := doJSON(t, app.Handler, http.MethodGet, route, other.AccessToken, nil); rec.Code != http.StatusNotFound {
				t.Fatalf("foreign GET %s returned %d", route, rec.Code)
			}
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+happyOrderID+"/cancel", other.AccessToken, map[string]string{"reason": "Wrong owner"}); rec.Code != http.StatusNotFound {
			t.Fatalf("foreign cancellation returned %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments", other.AccessToken, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
			t.Fatal("unexpected foreign shipment list", rec.Body.String())
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments/"+happyShipmentID, buyerAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatal("owner cannot read shipment", rec.Code)
		}

		// Shipment GET by ID + bad UUID + 404
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments/bad-id", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad shipment id, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments/"+uuid.New().String(), warehouseAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown shipment, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments/"+happyShipmentID, warehouseAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatalf("expected 200 shipment by id, got %d", rec.Code)
		}

		// Transition: start-picking -> pack -> dispatch -> deliver + invalid transition/validation checks
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/bad-id/start-picking", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id start-picking, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/start-picking", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 start-picking, got %d: %s", rec.Code, rec.Body.String())
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/start-picking", warehouseAuth.AccessToken, nil); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 double start-picking, got %d", rec.Code)
		}

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/bad-id/pack", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id pack, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/pack", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 pack, got %d", rec.Code)
		}

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/bad-id/dispatch", warehouseAuth.AccessToken, map[string]any{"carrier": "DHL"}); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id dispatch, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/dispatch", warehouseAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json dispatch, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/dispatch", warehouseAuth.AccessToken, map[string]any{"carrier": ""}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 empty carrier dispatch, got %d", rec.Code)
		}
		trk := "ORD-TRK-001"
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/dispatch", warehouseAuth.AccessToken, map[string]any{
			"carrier": "FedEx Freight", "trackingCode": trk,
		}); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 dispatch, got %d: %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)

		// Verify Order transitioned to Shipped & Inventory committed dispatch
		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+happyOrderID, buyerAuth.AccessToken, nil)
			_ = json.Unmarshal(r.Body.Bytes(), &orderDetail)
			return orderDetail.Status == "Shipped"
		}, "order Shipped")

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/bad-id/deliver", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id deliver, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+happyShipmentID+"/deliver", warehouseAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 deliver, got %d", rec.Code)
		}
		// Fetch delivered shipment to verify dispatchedAtUtc and deliveredAtUtc timestamps are populated
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/shipments/"+happyShipmentID, warehouseAuth.AccessToken, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"deliveredAtUtc"`) {
			t.Fatalf("expected 200 delivered shipment with timestamps, got %d: %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)

		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+happyOrderID, buyerAuth.AccessToken, nil)
			_ = json.Unmarshal(r.Body.Bytes(), &orderDetail)
			return orderDetail.Status == "Delivered"
		}, "order Delivered")

		// Cancelling delivered order returns 409
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+happyOrderID+"/cancel", buyerAuth.AccessToken, map[string]string{"reason": "too late"}); rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 cancel delivered order, got %d", rec.Code)
		}

		// Stock shortage compensation saga: request 999 units -> StockRejected
		shortRec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": []map[string]any{{"productId": customProductID, "quantity": 999}},
		})
		if shortRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 shortage order, got %d", shortRec.Code)
		}
		var shortOut map[string]string
		_ = json.Unmarshal(shortRec.Body.Bytes(), &shortOut)
		shortOrderID := shortOut["orderId"]
		flushAllOutboxesAndBus(t, ctx, app)

		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+shortOrderID, buyerAuth.AccessToken, nil)
			_ = json.Unmarshal(r.Body.Bytes(), &orderDetail)
			return orderDetail.Status == "StockRejected"
		}, "order StockRejected")
		if orderDetail.RejectionReason == nil || *orderDetail.RejectionReason == "" {
			t.Fatal("expected non-empty rejectionReason on StockRejected order")
		}

		// Order cancellation saga: place order -> Confirmed + Pending shipment -> cancel with empty body -> stock released & shipment cancelled
		cancelOrdRec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": []map[string]any{{"productId": customProductID, "quantity": 2}},
		})
		var cancelOut map[string]string
		_ = json.Unmarshal(cancelOrdRec.Body.Bytes(), &cancelOut)
		cancelOrderID := cancelOut["orderId"]
		flushAllOutboxesAndBus(t, ctx, app)

		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+cancelOrderID, buyerAuth.AccessToken, nil)
			_ = json.Unmarshal(r.Body.Bytes(), &orderDetail)
			return orderDetail.Status == "Confirmed"
		}, "cancel target order Confirmed")

		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/bad-id/cancel", buyerAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad id cancel, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+cancelOrderID+"/cancel", buyerAuth.AccessToken, "{bad"); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 bad json cancel, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+uuid.New().String()+"/cancel", buyerAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 cancel unknown order, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+cancelOrderID+"/cancel", buyerAuth.AccessToken, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("expected 204 cancel order with empty body, got %d: %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)

		// Verify shipment for cancelOrderID transitioned to Cancelled
		waitUntil(t, 5*time.Second, func() bool {
			r := doJSON(t, app.Handler, http.MethodGet, "/api/shipments?status=Cancelled", warehouseAuth.AccessToken, nil)
			var cancelled domain.PagedList[shpfeatures.ShipmentResponse]
			_ = json.Unmarshal(r.Body.Bytes(), &cancelled)
			for _, s := range cancelled.Items {
				if s.OrderID == cancelOrderID {
					return true
				}
			}
			return false
		}, "shipment Cancelled")

		// Fallback customer path: delete buyer from orders.customers, place order -> auto-creates customer row
		_, _ = pool.Exec(ctx, "DELETE FROM orders.customers WHERE id = $1", buyerAuth.UserID)
		fbRec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
			"shippingStreet": "50 Fallback Ave", "shippingCity": "Denver", "shippingCountry": "USA", "shippingPostalCode": "80202",
			"items": []map[string]any{{"productId": customProductID, "quantity": 1}},
		})
		if fbRec.Code != http.StatusCreated {
			t.Fatalf("expected 201 with fallback customer creation, got %d: %s", fbRec.Code, fbRec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)

		// List orders (buyer + admin + filters + empty status) & Overview & GetOrderByID 400/404
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders?page=1&pageSize=10", buyerAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatalf("GET orders buyer failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders?mineOnly=false&status=Delivered&page=1&pageSize=10", adminAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatalf("GET orders admin failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders?status=NoSuchStatus", adminAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatalf("GET orders empty status failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders/overview", adminAuth.AccessToken, nil); rec.Code != http.StatusOK {
			t.Fatalf("GET orders overview failed: %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders/bad-id", buyerAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 bad order id, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+uuid.New().String(), buyerAuth.AccessToken, nil); rec.Code != http.StatusNotFound {
			t.Fatalf("expected 404 unknown order, got %d", rec.Code)
		}
	})

	// 6. Concurrent FOR UPDATE stock reservation contention test
	t.Run("ConcurrentForUpdateStockContention", func(t *testing.T) {
		// Provision a scarce product with exact stock = 2
		scarceRec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", catalogAuth.AccessToken, map[string]any{
			"categoryId":         customCategoryID,
			"sku":                "SCARCE-LOCK-01",
			"name":               "Scarce Lock SKU",
			"unitPrice":          999.00,
			"currency":           "USD",
			"weightGrams":        1000,
			"publishImmediately": true,
		})
		if scarceRec.Code != http.StatusCreated {
			t.Fatalf("create scarce product failed: %d %s", scarceRec.Code, scarceRec.Body.String())
		}
		var scarceOut map[string]string
		_ = json.Unmarshal(scarceRec.Body.Bytes(), &scarceOut)
		scarceID := scarceOut["productId"]
		flushAllOutboxesAndBus(t, ctx, app)
		stockProduct(t, app.Handler, warehouseAuth.AccessToken, scarceID, 2, 1)

		// Fire 5 concurrent orders each requesting 1 unit -> exactly 2 Confirmed, 3 StockRejected, 0 oversell!
		const racers = 5
		orderIDs := make([]string, racers)
		var wg sync.WaitGroup
		for i := 0; i < racers; i++ {
			i := i
			wg.Add(1)
			go func() {
				defer wg.Done()
				r := doJSON(t, app.Handler, http.MethodPost, "/api/orders", buyerAuth.AccessToken, map[string]any{
					"shippingStreet": "99 Race Rd", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
					"items": []map[string]any{{"productId": scarceID, "quantity": 1}},
				})
				if r.Code == http.StatusCreated {
					var o map[string]string
					_ = json.Unmarshal(r.Body.Bytes(), &o)
					orderIDs[i] = o["orderId"]
				}
			}()
		}
		wg.Wait()
		flushAllOutboxesAndBus(t, ctx, app)

		var confirmed, rejected int
		waitUntil(t, 5*time.Second, func() bool {
			confirmed, rejected = 0, 0
			for _, oid := range orderIDs {
				r := doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+oid, buyerAuth.AccessToken, nil)
				var det ordfeatures.OrderResponse
				_ = json.Unmarshal(r.Body.Bytes(), &det)
				switch det.Status {
				case "Confirmed":
					confirmed++
				case "StockRejected":
					rejected++
				}
			}
			return confirmed+rejected == racers
		}, "all 5 concurrent orders settled")

		if confirmed != 2 || rejected != 3 {
			t.Fatalf("expected exactly 2 Confirmed and 3 StockRejected, got confirmed=%d rejected=%d", confirmed, rejected)
		}

		stockRec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock/"+scarceID, "", nil)
		var si invfeatures.StockItemResponse
		_ = json.Unmarshal(stockRec.Body.Bytes(), &si)
		if si.AvailableQuantity != 0 || si.QuantityReserved != 2 {
			t.Fatalf("expected available=0 reserved=2, got %+v", si)
		}
	})

	// 7. OIDC mode: local auth disabled + real JWKS asymmetric verification + JIT provisioning
	t.Run("OidcModeAndJITProvisioning", func(t *testing.T) {
		oidcCtx, oidcCancel := context.WithCancel(ctx)
		defer oidcCancel()

		privKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
		if err != nil {
			t.Fatalf("failed generating ECDSA key: %v", err)
		}
		const kid = "modular-monolith-integration-es256"
		xBytes := privKey.PublicKey.X.FillBytes(make([]byte, 32))
		yBytes := privKey.PublicKey.Y.FillBytes(make([]byte, 32))
		var idpSrv *httptest.Server
		idpSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/.well-known/openid-configuration":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"issuer":                                idpSrv.URL,
					"jwks_uri":                              idpSrv.URL + "/jwks",
					"id_token_signing_alg_values_supported": []string{"ES256"},
				})
			case "/jwks":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"keys": []map[string]any{
						{
							"kty": "EC",
							"crv": "P-256",
							"use": "sig",
							"alg": "ES256",
							"kid": kid,
							"x":   base64.RawURLEncoding.EncodeToString(xBytes),
							"y":   base64.RawURLEncoding.EncodeToString(yBytes),
						},
					},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer idpSrv.Close()

		oidcCfg := baseTestConfig(dbURL)
		oidcCfg.ApplyMigrationsOnStartup = false
		oidcCfg.SeedDemoData = false
		oidcCfg.AuthMode = "Oidc"
		oidcCfg.OidcAuthority = idpSrv.URL
		oidcCfg.OidcAudience = "modular-monolith-api"
		oidcCfg.OidcRequireHttpsMetadata = false
		oidcCfg.OidcAutoProvisionUsers = true

		oidcApp, err := newApp(oidcCtx, pool, oidcCfg)
		if err != nil {
			t.Fatalf("newApp(Oidc) failed: %v", err)
		}

		// Architecture endpoint reflects OIDC authority
		archRec := doJSON(t, oidcApp.Handler, http.MethodGet, "/api/system/architecture", "", nil)
		if archRec.Code != http.StatusOK || !strings.Contains(archRec.Body.String(), idpSrv.URL) {
			t.Fatalf("expected oidcAuthority in architecture response: %s", archRec.Body.String())
		}

		// Local register & login disabled in OIDC mode
		if rec := doJSON(t, oidcApp.Handler, http.MethodPost, "/api/users/register", "", map[string]string{}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 local register disabled in Oidc mode, got %d", rec.Code)
		}
		if rec := doJSON(t, oidcApp.Handler, http.MethodPost, "/api/users/login", "", map[string]string{}); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 local login disabled in Oidc mode, got %d", rec.Code)
		}

		// Brand-new OIDC user JIT provisioned on first call (ES256 signed via mock IdP JWKS)
		signClaims := func(claims jwt.MapClaims) string {
			claims["iss"] = oidcCfg.OidcAuthority
			claims["aud"] = []string{oidcCfg.OidcAudience}
			claims["exp"] = time.Now().Add(time.Hour).Unix()
			tok := jwt.NewWithClaims(jwt.SigningMethodES256, claims)
			tok.Header["kid"] = kid
			s, err := tok.SignedString(privKey)
			if err != nil {
				t.Fatalf("sign oidc token failed: %v", err)
			}
			return s
		}
		signOidc := func(sub, email string) string {
			return signClaims(jwt.MapClaims{"sub": sub, "email": email, "given_name": "Oidc", "family_name": "Tester"})
		}
		me := func(token string) (int, map[string]any) {
			rec := doJSON(t, oidcApp.Handler, http.MethodGet, "/api/users/me", token, nil)
			var body map[string]any
			_ = json.Unmarshal(rec.Body.Bytes(), &body)
			return rec.Code, body
		}

		// Entra-style tokens carry "oid" and a display name instead of "sub" and given/family names.
		if code, body := me(signClaims(jwt.MapClaims{"oid": "entra-object-1", "preferred_username": "Ada@Example.com", "name": "Ada King Lovelace"})); code != http.StatusOK ||
			body["email"] != "ada@example.com" || body["firstName"] != "Ada" || body["lastName"] != "King Lovelace" {
			t.Fatalf("OIDC oid/name claims: %d %v", code, body)
		}
		// Without any name the local part of the email and "User" stand in.
		if code, body := me(signClaims(jwt.MapClaims{"sub": "auth0|nameless-1", "upn": "grace@example.com"})); code != http.StatusOK ||
			body["firstName"] != "grace" || body["lastName"] != "User" {
			t.Fatalf("OIDC nameless claims: %d %v", code, body)
		}
		// An identity the users module cannot accept is never provisioned.
		if code, _ := me(signClaims(jwt.MapClaims{"sub": "auth0|long-email", "email": strings.Repeat("a", 260) + "@example.com"})); code != http.StatusForbidden {
			t.Fatalf("OIDC token with an over-long email: expected 403, got %d", code)
		}
		// A token that names no subject at all is rejected.
		if code, _ := me(signClaims(jwt.MapClaims{"email": "nobody@example.com"})); code != http.StatusUnauthorized {
			t.Fatalf("OIDC token without a subject: expected 401, got %d", code)
		}

		jitTok := signOidc("auth0|brand-new-1", "jit.user@example.com")
		if rec := doJSON(t, oidcApp.Handler, http.MethodGet, "/api/users/me", jitTok, nil); rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "jit.user@example.com") {
			t.Fatalf("OIDC JIT /me failed: %d %s", rec.Code, rec.Body.String())
		}

		// An existing account cannot be claimed by an unrelated OIDC subject.
		linkTok := signOidc("auth0|linked-buyer-1", "buyer@example.com")
		if rec := doJSON(t, oidcApp.Handler, http.MethodGet, "/api/users/me", linkTok, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("OIDC email link /me failed: %d %s", rec.Code, rec.Body.String())
		}
		// Repeated JIT requests for the original external user remain idempotent.
		if rec := doJSON(t, oidcApp.Handler, http.MethodGet, "/api/users/me", jitTok, nil); rec.Code != http.StatusOK {
			t.Fatalf("idempotent JIT lookup failed: %d", rec.Code)
		}
	})

	// 8. Readiness returns 503 Unhealthy when a schema is missing
	t.Run("ReadinessUnhealthyWhenSchemaMissing", func(t *testing.T) {
		_, err := pool.Exec(ctx, "DROP SCHEMA IF EXISTS shipments CASCADE")
		if err != nil {
			t.Fatalf("drop shipments schema failed: %v", err)
		}
		rec := doJSON(t, app.Handler, http.MethodGet, "/ready", "", nil)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503 when shipments schema missing, got %d: %s", rec.Code, rec.Body.String())
		}
		// Restore migrations so DB ends clean
		if err := applyMigrations(ctx, pool); err != nil {
			t.Fatalf("restore migrations failed: %v", err)
		}

		// VerifyZeroPublicSchemaTables detects leaked public tables
		if _, err := pool.Exec(ctx, "CREATE TABLE IF NOT EXISTS public._modular_monolith_leak_check (id int)"); err != nil {
			t.Fatalf("create temp public table failed: %v", err)
		}
		defer func() {
			_, _ = pool.Exec(context.Background(), "DROP TABLE IF EXISTS public._modular_monolith_leak_check")
		}()
		if err := common.VerifyZeroPublicSchemaTables(ctx, pool); err == nil {
			t.Fatal("expected VerifyZeroPublicSchemaTables to fail when table exists in public")
		}
		if _, err := pool.Exec(ctx, "DROP TABLE IF EXISTS public._modular_monolith_leak_check"); err != nil {
			t.Fatalf("drop temp public table failed: %v", err)
		}
	})
}

type stubEvt struct {
	id uuid.UUID
	ts time.Time
}

func (e stubEvt) EventID() uuid.UUID       { return e.id }
func (e stubEvt) OccurredOnUTC() time.Time { return e.ts }
func (stubEvt) EventTypeName() string      { return "CustomDlIntegrationEvent" }

func testSupplierReceiving(t *testing.T, handler http.Handler, token, buyerToken, productID string) {
	t.Helper()
	const base = "/api/inventory/purchase-orders"
	post := func(path string, body any, expected int) []byte {
		t.Helper()
		rec := doJSON(t, handler, http.MethodPost, path, token, body)
		if rec.Code != expected {
			t.Fatalf("POST %s expected %d, got %d: %s", path, expected, rec.Code, rec.Body.String())
		}
		return rec.Body.Bytes()
	}
	open := func() string {
		t.Helper()
		data := post(base, map[string]any{"productId": productID, "supplier": "  Allied Supply  ", "quantity": 5}, http.StatusCreated)
		var result struct {
			ID string `json:"purchaseOrderId"`
		}
		if err := json.Unmarshal(data, &result); err != nil || result.ID == "" {
			t.Fatalf("invalid purchase order ID: %s", data)
		}
		return result.ID
	}
	stock := func() int {
		t.Helper()
		rec := doJSON(t, handler, http.MethodGet, "/api/inventory/stock/"+productID, token, nil)
		var item struct {
			OnHand int `json:"quantityOnHand"`
		}
		if rec.Code != 200 || json.Unmarshal(rec.Body.Bytes(), &item) != nil {
			t.Fatalf("stock query failed: %s", rec.Body)
		}
		return item.OnHand
	}
	if rec := doJSON(t, handler, http.MethodGet, base, buyerToken, nil); rec.Code != http.StatusForbidden {
		t.Fatalf("buyer can see supplier orders: %d", rec.Code)
	}
	post(base, map[string]any{"productId": productID, "supplier": " ", "quantity": 1}, http.StatusBadRequest)
	post(base, map[string]any{"productId": productID, "supplier": "Allied", "quantity": 1000001}, http.StatusBadRequest)
	post(base, map[string]any{"productId": uuid.New(), "supplier": "Allied", "quantity": 1}, http.StatusNotFound)
	post(base+"/"+uuid.NewString()+"/cancel", nil, http.StatusNotFound)
	before := stock()
	id := open()
	receiptPath := base + "/" + id + "/receive"
	post(receiptPath, map[string]any{"quantity": 2, "receiptReference": " "}, http.StatusBadRequest)
	partial := map[string]any{"quantity": 2, "receiptReference": "  ASN-201  "}
	results := make(chan int, 2)
	for range 2 {
		go func() { results <- doJSON(t, handler, http.MethodPost, receiptPath, token, partial).Code }()
	}
	for range 2 {
		if code := <-results; code != http.StatusNoContent {
			t.Fatalf("concurrent receipt returned %d", code)
		}
	}
	post(receiptPath, map[string]any{"quantity": 1, "receiptReference": "ASN-201"}, http.StatusConflict)
	post(receiptPath, map[string]any{"quantity": 4, "receiptReference": "ASN-202"}, http.StatusConflict)
	post(base+"/"+id+"/cancel", nil, http.StatusNoContent)
	post(base+"/"+id+"/cancel", nil, http.StatusNoContent)
	post(receiptPath, partial, http.StatusNoContent)
	post(receiptPath, map[string]any{"quantity": 1, "receiptReference": "ASN-203"}, http.StatusConflict)

	completed := open()
	post(base+"/"+completed+"/receive", map[string]any{"quantity": 5, "receiptReference": "ASN-201"}, http.StatusNoContent)
	post(base+"/"+completed+"/cancel", nil, http.StatusConflict)
	if got := stock(); got != before+7 {
		t.Fatalf("stock after receipts = %d, want %d", got, before+7)
	}

	rec := doJSON(t, handler, http.MethodGet, base, token, nil)
	var page domain.PagedList[struct {
		ID       string `json:"id"`
		Supplier string `json:"supplier"`
		Status   string `json:"status"`
		Received int    `json:"receivedQuantity"`
	}]
	err := json.Unmarshal(rec.Body.Bytes(), &page)
	orders := page.Items
	if rec.Code != http.StatusOK || err != nil || page.TotalCount != 2 || len(orders) < 2 ||
		orders[0].ID != completed || orders[0].Status != "Received" || orders[1].ID != id ||
		orders[1].Supplier != "Allied Supply" || orders[1].Status != "Cancelled" || orders[1].Received != 2 {
		t.Fatalf("unexpected purchase orders: %s", rec.Body)
	}
}
