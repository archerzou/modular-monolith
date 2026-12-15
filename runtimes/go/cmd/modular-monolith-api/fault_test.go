package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// injectedFault is the message every injected database failure raises; it must never reach a client.
const injectedFault = "injected database fault"

// faultTables lists every module table. Each one is made to fail in turn: on writes (a statement trigger
// that raises), at commit (a deferred constraint trigger) and on every access (the table is renamed away).
var faultTables = map[string][]string{
	"users":     {"users", "user_roles", "roles", "permissions", "role_permissions", "outbox_messages", "outbox_message_consumers", "inbox_messages", "inbox_message_consumers"},
	"catalog":   {"categories", "products", "outbox_messages", "outbox_message_consumers", "inbox_messages", "inbox_message_consumers"},
	"inventory": {"stock_items", "stock_movements", "stock_reservations", "stock_reservation_lines", "cancelled_orders", "discontinued_products", "purchase_orders", "purchase_order_receipts", "outbox_messages", "outbox_message_consumers", "inbox_messages", "inbox_message_consumers"},
	"orders":    {"customers", "orders", "order_items", "outbox_messages", "outbox_message_consumers", "inbox_messages", "inbox_message_consumers"},
	"shipments": {"shipments", "shipment_items", "cancelled_orders", "outbox_messages", "outbox_message_consumers", "inbox_messages", "inbox_message_consumers"},
}

// TestDatabaseFaultsBecomeOpaqueServerErrors breaks one table at a time and drives every write endpoint, the
// event handlers and the outbox through it. Every failure must come back as a generic 500 ProblemDetails
// (never a panic, never the database's message), and everything must work again once the fault is gone.
func TestDatabaseFaultsBecomeOpaqueServerErrors(t *testing.T) {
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
	cfg.EventBusTransport = "InMemory"
	app, err := newApp(ctx, pool, cfg)
	if err != nil {
		t.Fatalf("newApp failed: %v", err)
	}
	// Every injected fault is logged as an unexpected error; keep the test output readable.
	previousLogger := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer slog.SetDefault(previousLogger)
	flushAllOutboxesAndBus(t, ctx, app)

	w := newFaultWorkload(t, ctx, app)

	for schema, tables := range faultTables {
		installFaultFunction(t, ctx, pool, schema)
		for _, table := range tables {
			name := schema + "." + table
			trigger := fmt.Sprintf(
				"CREATE TRIGGER zz_injected_fault BEFORE INSERT OR UPDATE OR DELETE ON %s FOR EACH STATEMENT EXECUTE FUNCTION %s.zz_injected_fault()",
				name, schema)
			mustExec(t, ctx, pool, trigger)
			w.run("writes to " + name + " fail")
			mustExec(t, ctx, pool, "DROP TRIGGER zz_injected_fault ON "+name)

			// A deferred constraint trigger fails the transaction only at COMMIT.
			mustExec(t, ctx, pool, fmt.Sprintf(
				"CREATE CONSTRAINT TRIGGER zz_injected_fault AFTER INSERT OR UPDATE OR DELETE ON %s DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION %s.zz_injected_fault()",
				name, schema))
			w.run("commits that touch " + name + " fail")
			mustExec(t, ctx, pool, "DROP TRIGGER zz_injected_fault ON "+name)

			mustExec(t, ctx, pool, fmt.Sprintf("ALTER TABLE %s RENAME TO zz_%s_unavailable", name, table))
			w.run(name + " is unavailable")
			mustExec(t, ctx, pool, fmt.Sprintf("ALTER TABLE %s.zz_%s_unavailable RENAME TO %s", schema, table, table))
		}
		mustExec(t, ctx, pool, fmt.Sprintf("DROP FUNCTION %s.zz_injected_fault()", schema))
	}

	// A request whose caller has gone away fails on its first database call; that is a server error as well.
	gone, stop := context.WithCancel(ctx)
	stop()
	w.requestCtx = gone
	w.run("the caller has gone away")
	w.requestCtx = nil

	// With the database healthy again, the same workload succeeds end to end.
	w.strict = true
	w.run("healthy database")
	if w.serverErrors == 0 {
		t.Fatal("expected the injected faults to produce server errors")
	}
}

func installFaultFunction(t *testing.T, ctx context.Context, pool *pgxpool.Pool, schema string) {
	t.Helper()
	mustExec(t, ctx, pool, fmt.Sprintf(`CREATE OR REPLACE FUNCTION %s.zz_injected_fault() RETURNS trigger
LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '%s'; END $$`, schema, injectedFault))
}

func mustExec(t *testing.T, ctx context.Context, pool *pgxpool.Pool, sql string) {
	t.Helper()
	if _, err := pool.Exec(ctx, sql); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

type faultWorkload struct {
	t            *testing.T
	ctx          context.Context
	app          *App
	admin        string
	catalog      string
	warehouse    string
	buyer        string
	categoryID   string
	productID    string
	strict       bool
	requestCtx   context.Context
	headers      map[string]string
	step         string
	serverErrors int
}

func newFaultWorkload(t *testing.T, ctx context.Context, app *App) *faultWorkload {
	t.Helper()
	w := &faultWorkload{
		t:         t,
		ctx:       ctx,
		app:       app,
		admin:     loginAs(t, app.Handler, "admin@example.com", "Demo!Admin123").AccessToken,
		catalog:   loginAs(t, app.Handler, "catalog@example.com", "Demo!Catalog123").AccessToken,
		warehouse: loginAs(t, app.Handler, "warehouse@example.com", "Demo!Warehouse123").AccessToken,
		buyer:     loginAs(t, app.Handler, "buyer@example.com", "Demo!Buyer123").AccessToken,
	}
	w.strict = true
	w.step = "setup"
	w.categoryID = w.id(w.call(http.MethodPost, "/api/catalog/categories", w.catalog, map[string]any{
		"slug": "fault-" + short(), "name": "Fault injection",
	}), "categoryId")
	w.productID = w.createProduct(100000)
	// Provision its stock now: once faults start, the ProductPublished delivery could be dead-lettered.
	w.flush()
	w.call(http.MethodGet, "/api/inventory/stock/"+w.productID, w.warehouse, nil)
	w.strict = false
	return w
}

func short() string {
	return strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
}

// call sends one request. A healthy database must answer below 500; a broken one may answer 500, but only
// with the generic ProblemDetails.
func (w *faultWorkload) call(method, path, token string, body any) []byte {
	w.t.Helper()
	var rec *httptest.ResponseRecorder
	if w.requestCtx == nil && len(w.headers) == 0 {
		rec = doJSON(w.t, w.app.Handler, method, path, token, body)
	} else {
		var payload io.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			payload = bytes.NewReader(raw)
		}
		requestCtx := w.requestCtx
		if requestCtx == nil {
			requestCtx = w.ctx
		}
		req := httptest.NewRequestWithContext(requestCtx, method, path, payload)
		for name, value := range w.headers {
			req.Header.Set(name, value)
		}
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		rec = httptest.NewRecorder()
		w.app.Handler.ServeHTTP(rec, req)
	}
	text := rec.Body.String()
	// The dead-letter list is the operators' view of handler failures, so it shows their messages by design.
	operatorView := strings.HasPrefix(path, "/api/system/event-bus/dead-letters")
	if !operatorView && (strings.Contains(text, injectedFault) || strings.Contains(text, "_unavailable") || strings.Contains(text, "SQLSTATE")) {
		w.t.Fatalf("[%s] %s %s leaked the database error: %s", w.step, method, path, text)
	}
	switch {
	case w.strict && rec.Code >= http.StatusBadRequest:
		w.t.Fatalf("[%s] %s %s returned %d on a healthy database: %s", w.step, method, path, rec.Code, text)
	case rec.Code < http.StatusInternalServerError:
	case rec.Code == http.StatusServiceUnavailable && path == "/ready" && !w.strict:
		// Readiness reports the failed schema checks instead.
	case rec.Code == http.StatusInternalServerError && !w.strict:
		w.serverErrors++
		if !strings.HasPrefix(rec.Header().Get("Content-Type"), "application/problem+json") ||
			!strings.Contains(text, `"title":"Server failure"`) {
			w.t.Fatalf("[%s] %s %s returned a 500 that is not the generic ProblemDetails: %s", w.step, method, path, text)
		}
	default:
		w.t.Fatalf("[%s] %s %s returned %d: %s", w.step, method, path, rec.Code, text)
	}
	return rec.Body.Bytes()
}

func (w *faultWorkload) id(body []byte, field string) string {
	var out map[string]any
	if json.Unmarshal(body, &out) != nil {
		return ""
	}
	if value, ok := out[field].(string); ok {
		return value
	}
	return ""
}

// createProduct publishes a product and, once Inventory has provisioned it, counts in its opening stock.
func (w *faultWorkload) createProduct(stock int) string {
	id := w.id(w.call(http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
		"categoryId": w.categoryID, "sku": "FLT-" + short(), "name": "Fault probe", "unitPrice": 12.5,
		"currency": "USD", "weightGrams": 100, "publishImmediately": true,
	}), "productId")
	if id != "" && stock > 0 {
		w.flush()
		w.call(http.MethodPut, "/api/inventory/stock/"+id+"/adjust", w.warehouse, map[string]any{
			"quantityDelta": stock, "reorderThreshold": 1, "reason": "Opening stock",
		})
	}
	return id
}

func (w *faultWorkload) flush() {
	for range 3 {
		_ = w.app.Users.Outbox.ProcessPending(w.ctx)
		_ = w.app.Catalog.Outbox.ProcessPending(w.ctx)
		_ = w.app.Inventory.Outbox.ProcessPending(w.ctx)
		_ = w.app.Orders.Outbox.ProcessPending(w.ctx)
		_ = w.app.Shipments.Outbox.ProcessPending(w.ctx)
		w.app.Diagnostics.WaitForIdle(w.ctx, 3*time.Second)
	}
}

func (w *faultWorkload) placeOrder(productID string) string {
	return w.id(w.call(http.MethodPost, "/api/orders", w.buyer, map[string]any{
		"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
		"items": []map[string]any{{"productId": productID, "quantity": 1}},
	}), "orderId")
}

// placeOrderTwice places an order with an Idempotency-Key and retries it, as a client would after a timeout.
func (w *faultWorkload) placeOrderTwice(productID string) string {
	w.headers = map[string]string{"Idempotency-Key": "fault-" + short()}
	defer func() { w.headers = nil }()
	first := w.placeOrder(productID)
	if retried := w.placeOrder(productID); first != "" && retried != "" && retried != first {
		w.t.Fatalf("[%s] a retried order with the same Idempotency-Key created %s after %s", w.step, retried, first)
	}
	return first
}

func (w *faultWorkload) run(step string) {
	w.t.Helper()
	w.step = step

	// Users: register, profile, role.
	userID := w.id(w.call(http.MethodPost, "/api/users/register", "", map[string]any{
		"email": "fault-" + short() + "@example.com", "password": "Fault!Probe123", "firstName": "Fault", "lastName": "Probe",
	}), "userId")
	w.call(http.MethodPost, "/api/users/login", "", map[string]any{"email": "buyer@example.com", "password": "Demo!Buyer123"})
	w.call(http.MethodPut, "/api/users/me/profile", w.buyer, map[string]any{"firstName": "Liam", "lastName": "O'Connor"})
	if userID != "" {
		w.call(http.MethodPut, "/api/users/"+userID+"/role", w.admin, map[string]any{"roleName": "WarehouseOperator"})
	}

	// Catalog: a new category and product, then every product change.
	w.call(http.MethodPost, "/api/catalog/categories", w.catalog, map[string]any{"slug": "fault-" + short(), "name": "Fault"})
	productID := w.createProduct(5)
	draftID := w.id(w.call(http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
		"categoryId": w.categoryID, "sku": "FLT-" + short(), "name": "Fault draft", "unitPrice": 3,
		"currency": "USD", "weightGrams": 10, "publishImmediately": false,
	}), "productId")
	if draftID != "" {
		w.call(http.MethodPost, "/api/catalog/products/"+draftID+"/publish", w.catalog, nil)
	}
	w.call(http.MethodPut, "/api/catalog/products/"+w.productID, w.catalog, map[string]any{"name": "Fault probe", "weightGrams": 100})
	w.call(http.MethodPut, "/api/catalog/products/"+w.productID+"/price", w.catalog, map[string]any{"unitPrice": 12.5})
	w.flush()

	// Inventory: restock, adjust and a purchase order lifecycle.
	w.call(http.MethodPost, "/api/inventory/stock/"+w.productID+"/restock", w.warehouse, map[string]any{"quantity": 2})
	w.call(http.MethodPut, "/api/inventory/stock/"+w.productID+"/adjust", w.warehouse, map[string]any{"quantityDelta": -1, "reason": "fault"})
	purchaseOrderID := w.id(w.call(http.MethodPost, "/api/inventory/purchase-orders", w.warehouse, map[string]any{
		"productId": w.productID, "supplier": "Fault Supply", "quantity": 4,
	}), "purchaseOrderId")
	if purchaseOrderID != "" {
		w.call(http.MethodPost, "/api/inventory/purchase-orders/"+purchaseOrderID+"/receive", w.warehouse,
			map[string]any{"quantity": 2, "receiptReference": "ASN-" + short()})
		w.call(http.MethodPost, "/api/inventory/purchase-orders/"+purchaseOrderID+"/cancel", w.warehouse, nil)
	}

	// Orders: one order goes all the way to delivery, another is cancelled.
	shippedOrderID := w.placeOrderTwice(w.productID)
	cancelledOrderID := w.placeOrder(w.productID)
	w.flush()
	if cancelledOrderID != "" {
		w.call(http.MethodPost, "/api/orders/"+cancelledOrderID+"/cancel", w.buyer, nil)
	}
	if shippedOrderID != "" {
		var shipments struct {
			Items []struct {
				ID      string `json:"id"`
				OrderID string `json:"orderId"`
			} `json:"items"`
		}
		_ = json.Unmarshal(w.call(http.MethodGet, "/api/shipments?pageSize=100", w.warehouse, nil), &shipments)
		for _, shipment := range shipments.Items {
			if shipment.OrderID != shippedOrderID {
				continue
			}
			base := "/api/shipments/" + shipment.ID
			w.call(http.MethodPost, base+"/start-picking", w.warehouse, nil)
			w.call(http.MethodPost, base+"/pack", w.warehouse, nil)
			w.call(http.MethodPost, base+"/dispatch", w.warehouse, map[string]any{"carrier": "DHL", "trackingCode": "FLT-1"})
			w.call(http.MethodPost, base+"/deliver", w.warehouse, nil)
			w.call(http.MethodGet, base, w.warehouse, nil)
		}
	}
	if productID != "" {
		w.call(http.MethodPost, "/api/catalog/products/"+productID+"/discontinue", w.catalog, nil)
	}
	w.flush()

	// Every read model.
	for _, path := range []string{
		"/api/users", "/api/users/me", "/api/catalog/categories", "/api/catalog/products?pageSize=5",
		"/api/catalog/products/" + w.productID, "/api/inventory/stock", "/api/inventory/stock/" + w.productID,
		"/api/inventory/movements?limit=5", "/api/inventory/purchase-orders", "/api/orders", "/api/orders/overview",
		"/api/shipments", "/api/system/event-bus/dead-letters", "/ready",
		"/api/users?page=2&pageSize=1", "/api/inventory/stock?page=2&pageSize=1", "/api/inventory/purchase-orders?page=2&pageSize=1",
		"/api/shipments?page=2&pageSize=1",
	} {
		w.call(http.MethodGet, path, w.admin, nil)
	}
	if shippedOrderID != "" {
		w.call(http.MethodGet, "/api/orders/"+shippedOrderID, w.buyer, nil)
	}

	if w.strict && (userID == "" || productID == "" || shippedOrderID == "" || purchaseOrderID == "") {
		w.t.Fatalf("[%s] the workload did not complete on a healthy database", step)
	}
}
