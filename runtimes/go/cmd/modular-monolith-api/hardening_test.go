package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
	shpcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/contracts"
	shpdatabase "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

// TestReviewHardening covers idempotent order placement, the cancel/dispatch race, concurrent shipment
// transitions, message retention and the customer permission set.
func TestReviewHardening(t *testing.T) {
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
	cfg.OutboxRetentionDays = 7
	app, err := newApp(ctx, pool, cfg)
	if err != nil {
		t.Fatalf("newApp failed: %v", err)
	}
	flushAllOutboxesAndBus(t, ctx, app)
	w := newFaultWorkload(t, ctx, app)

	placeOrder := func(productID, key string, quantity int) (int, string) {
		body, _ := json.Marshal(map[string]any{
			"recipientName": "Dock", "shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA",
			"shippingPostalCode": "78701", "items": []map[string]any{{"productId": productID, "quantity": quantity}},
		})
		req := httptest.NewRequest(http.MethodPost, "/api/orders", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+w.buyer)
		if key != "" {
			req.Header.Set("Idempotency-Key", key)
		}
		rec := httptest.NewRecorder()
		app.Handler.ServeHTTP(rec, req)
		return rec.Code, w.id(rec.Body.Bytes(), "orderId")
	}
	stockOf := func(productID string) (int, int) {
		var item struct {
			OnHand   int `json:"quantityOnHand"`
			Reserved int `json:"quantityReserved"`
		}
		_ = json.Unmarshal(doJSON(t, app.Handler, http.MethodGet, "/api/inventory/stock/"+productID, "", nil).Body.Bytes(), &item)
		return item.OnHand, item.Reserved
	}

	t.Run("IdempotencyKey", func(t *testing.T) {
		productID := w.createProduct(10)
		key := "checkout-" + uuid.NewString()
		ids := make([]string, 4)
		var wg sync.WaitGroup
		for i := range ids {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				code, id := placeOrder(productID, key, 1)
				if code != http.StatusCreated {
					t.Errorf("expected 201, got %d", code)
				}
				ids[i] = id
			}(i)
		}
		wg.Wait()
		for _, id := range ids {
			if id == "" || id != ids[0] {
				t.Fatalf("expected one order for one key, got %v", ids)
			}
		}
		var count int
		if err := pool.QueryRow(ctx, "SELECT COUNT(*)::int FROM orders.orders WHERE idempotency_key = $1", key).Scan(&count); err != nil || count != 1 {
			t.Fatalf("expected one stored order, got %d (%v)", count, err)
		}
		if code, other := placeOrder(productID, key+"-2", 1); code != http.StatusCreated || other == ids[0] {
			t.Fatalf("a new key must place a new order, got %d %s", code, other)
		}
		if code, _ := placeOrder(productID, strings.Repeat("k", 101), 1); code != http.StatusBadRequest {
			t.Fatalf("expected 400 for an oversized key, got %d", code)
		}
		var order struct {
			OrderNumber string `json:"orderNumber"`
		}
		_ = json.Unmarshal(doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+ids[0], w.buyer, nil).Body.Bytes(), &order)
		if !regexp.MustCompile(`^ORD-\d{8}-[0-9A-F]{12}$`).MatchString(order.OrderNumber) {
			t.Fatalf("unexpected order number %q", order.OrderNumber)
		}
	})

	t.Run("CancelRefusedOncePickingStarts", func(t *testing.T) {
		productID := w.createProduct(4)
		code, orderID := placeOrder(productID, "", 2)
		if code != http.StatusCreated {
			t.Fatalf("place order: %d", code)
		}
		flushAllOutboxesAndBus(t, ctx, app)
		var shipments domain.PagedList[struct {
			ID             string `json:"id"`
			OrderID        string `json:"orderId"`
			ShipmentNumber string `json:"shipmentNumber"`
		}]
		_ = json.Unmarshal(doJSON(t, app.Handler, http.MethodGet, "/api/shipments?pageSize=100", w.warehouse, nil).Body.Bytes(), &shipments)
		shipmentID := ""
		for _, s := range shipments.Items {
			if s.OrderID == orderID {
				shipmentID = s.ID
				if !regexp.MustCompile(`^SHP-\d{8}-[0-9A-F]{12}$`).MatchString(s.ShipmentNumber) {
					t.Fatalf("unexpected shipment number %q", s.ShipmentNumber)
				}
			}
		}
		if shipmentID == "" {
			t.Fatal("no shipment for the order")
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+shipmentID+"/start-picking", w.warehouse, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("start picking: %d %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)
		rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders/"+orderID+"/cancel", w.buyer, map[string]string{"reason": "Changed my mind"})
		if rec.Code != http.StatusConflict || !strings.Contains(rec.Body.String(), "Orders.FulfilmentStarted") {
			t.Fatalf("expected 409 Orders.FulfilmentStarted, got %d %s", rec.Code, rec.Body.String())
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/shipments/"+shipmentID+"/dispatch", w.warehouse, map[string]any{"carrier": "DHL"}); rec.Code != http.StatusNoContent {
			t.Fatalf("dispatch: %d %s", rec.Code, rec.Body.String())
		}
		flushAllOutboxesAndBus(t, ctx, app)
		if onHand, reserved := stockOf(productID); onHand != 2 || reserved != 0 {
			t.Fatalf("expected 2 on hand and 0 reserved after dispatch, got %d/%d", onHand, reserved)
		}
	})

	t.Run("ShipmentTransitionThatLosesARaceIsRefused", func(t *testing.T) {
		productID := w.createProduct(4)
		code, orderID := placeOrder(productID, "", 1)
		if code != http.StatusCreated {
			t.Fatalf("place order: %d", code)
		}
		flushAllOutboxesAndBus(t, ctx, app)
		var shipmentID uuid.UUID
		if err := pool.QueryRow(ctx, "SELECT id FROM shipments.shipments WHERE order_id = $1", orderID).Scan(&shipmentID); err != nil {
			t.Fatalf("no shipment for the order: %v", err)
		}
		base := "/api/shipments/" + shipmentID.String()
		raised := func(eventType string) int {
			var count int
			if err := pool.QueryRow(ctx,
				"SELECT COUNT(*)::int FROM shipments.outbox_messages WHERE type = $1 AND content->>'shipmentId' = $2",
				eventType+".v1", shipmentID.String()).Scan(&count); err != nil {
				t.Fatal(err)
			}
			return count
		}

		// Another request starts picking between this one's read and its write: the stale write must not land.
		db := shpdatabase.NewDB(pool, outbox.NewSignal())
		res, err := db.ChangeShipment(ctx, shipmentID, func(sh *shpdomain.Shipment) domain.Result[struct{}] {
			if rec := doJSON(t, app.Handler, http.MethodPost, base+"/start-picking", w.warehouse, nil); rec.Code != http.StatusNoContent {
				t.Errorf("start picking: %d %s", rec.Code, rec.Body.String())
			}
			return sh.MarkPacked(time.Now())
		})
		if err != nil || !res.IsFailure() || res.Error().Code != "Shipments.ChangedConcurrently" || res.Error().Type != domain.ErrorTypeConflict {
			t.Fatalf("expected the 409 Shipments.ChangedConcurrently conflict, got %+v (%v)", res, err)
		}
		if count := raised(shpdomain.EventTypeShipmentFulfilmentStarted); count != 1 {
			t.Fatalf("expected fulfilment to start once, got %d events", count)
		}

		// Several operators dispatch the same shipment at once: one wins and raises the event, the rest get 409.
		codes := make([]int, 6)
		var wg sync.WaitGroup
		for i := range codes {
			wg.Add(1)
			go func(i int) {
				defer wg.Done()
				codes[i] = doJSON(t, app.Handler, http.MethodPost, base+"/dispatch", w.warehouse, map[string]any{"carrier": "DHL"}).Code
			}(i)
		}
		wg.Wait()
		dispatched := 0
		for _, code := range codes {
			switch code {
			case http.StatusNoContent:
				dispatched++
			case http.StatusConflict:
			default:
				t.Errorf("unexpected dispatch status %d", code)
			}
		}
		if count := raised(shpdomain.EventTypeShipmentDispatched); dispatched != 1 || count != 1 {
			t.Fatalf("expected one dispatch and one event, got %d dispatches (%v) and %d events", dispatched, codes, count)
		}
		flushAllOutboxesAndBus(t, ctx, app)
		if onHand, reserved := stockOf(productID); onHand != 3 || reserved != 0 {
			t.Fatalf("expected 3 on hand and 0 reserved after one dispatch, got %d/%d", onHand, reserved)
		}

		// A transition whose write fails is an opaque server error, and it works again once the fault is gone.
		installFaultFunction(t, ctx, pool, "shipments")
		mustExec(t, ctx, pool, "CREATE TRIGGER zz_injected_fault BEFORE UPDATE ON shipments.shipments FOR EACH STATEMENT EXECUTE FUNCTION shipments.zz_injected_fault()")
		rec := doJSON(t, app.Handler, http.MethodPost, base+"/deliver", w.warehouse, nil)
		mustExec(t, ctx, pool, "DROP TRIGGER zz_injected_fault ON shipments.shipments")
		mustExec(t, ctx, pool, "DROP FUNCTION shipments.zz_injected_fault()")
		if rec.Code != http.StatusInternalServerError || strings.Contains(rec.Body.String(), injectedFault) {
			t.Fatalf("expected an opaque 500, got %d %s", rec.Code, rec.Body.String())
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, base+"/deliver", w.warehouse, nil); rec.Code != http.StatusNoContent {
			t.Fatalf("deliver: %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("DispatchAfterReleaseTakesOnlyOnHandStock", func(t *testing.T) {
		productID := w.createProduct(10)
		now := time.Now().UTC()
		publish := func(evt ...any) {
			for _, e := range evt {
				var err error
				switch v := e.(type) {
				case ordcontracts.OrderPlacedIntegrationEvent:
					err = app.Bus.Publish(ctx, v)
				case ordcontracts.OrderCancelledIntegrationEvent:
					err = app.Bus.Publish(ctx, v)
				case shpcontracts.ShipmentDispatchedIntegrationEvent:
					err = app.Bus.Publish(ctx, v)
				}
				if err != nil {
					t.Fatal(err)
				}
				flushAllOutboxesAndBus(t, ctx, app)
			}
		}
		placed := func(orderID uuid.UUID, quantity int) ordcontracts.OrderPlacedIntegrationEvent {
			return ordcontracts.OrderPlacedIntegrationEvent{
				ID: uuid.New(), OccurredAtUTC: now, OrderID: orderID, OrderNumber: "ORD-RACE", CustomerID: uuid.New(),
				CustomerName: "Race", CustomerEmail: "race@example.com", ShippingStreet: "1 Main", ShippingCity: "Austin",
				ShippingCountry: "USA", ShippingPostalCode: "78701",
				Items: []ordcontracts.OrderLineItemContract{{ProductID: uuid.MustParse(productID), SKU: "RACE", ProductName: "Race", Quantity: quantity, UnitPrice: domain.MustMoney("1")}},
			}
		}
		cancelled, other := uuid.New(), uuid.New()
		publish(placed(cancelled, 3), placed(other, 4))
		publish(ordcontracts.OrderCancelledIntegrationEvent{ID: uuid.New(), OccurredAtUTC: now, OrderID: cancelled, Reason: "late"})
		dispatched := shpcontracts.ShipmentDispatchedIntegrationEvent{ID: uuid.New(), OccurredAtUTC: now, ShipmentID: uuid.New(), ShipmentNumber: "SHP-RACE", OrderID: cancelled, Carrier: "DHL"}
		publish(dispatched)
		dispatched.ID = uuid.New()
		publish(dispatched)
		if onHand, reserved := stockOf(productID); onHand != 7 || reserved != 4 {
			t.Fatalf("expected 7 on hand and the other order's 4 still reserved, got %d/%d", onHand, reserved)
		}
	})

	t.Run("RetentionPurgesOnlyExpiredMessages", func(t *testing.T) {
		expiredOutbox, freshOutbox, pending, expiredInbox, freshInbox := uuid.New(), uuid.New(), uuid.New(), uuid.New(), uuid.New()
		old := time.Now().UTC().AddDate(0, 0, -30)
		for _, stmt := range []struct {
			sql  string
			args []any
		}{
			{`INSERT INTO catalog.outbox_messages (id, type, content, occurred_on_utc, processed_on_utc, attempt_count)
			  VALUES ($1, 't', '{}', $4, $4, 0), ($2, 't', '{}', now(), now(), 0), ($3, 't', '{}', $4, NULL, 10)`, []any{expiredOutbox, freshOutbox, pending, old}},
			{`INSERT INTO catalog.outbox_message_consumers (outbox_message_id, name) VALUES ($1, 'c')`, []any{expiredOutbox}},
			{`INSERT INTO catalog.inbox_messages (id, type, content, occurred_on_utc, processed_on_utc)
			  VALUES ($1, 't', '{}', $3, $3), ($2, 't', '{}', now(), now())`, []any{expiredInbox, freshInbox, old}},
			{`INSERT INTO catalog.inbox_message_consumers (inbox_message_id, name) VALUES ($1, 'c')`, []any{expiredInbox}},
		} {
			if _, err := pool.Exec(ctx, stmt.sql, stmt.args...); err != nil {
				t.Fatal(err)
			}
		}
		purged, err := app.Catalog.Outbox.PurgeExpired(ctx)
		if err != nil || purged < 2 {
			t.Fatalf("expected the two expired messages purged, got %d (%v)", purged, err)
		}
		var remaining int
		_ = pool.QueryRow(ctx, `SELECT
			(SELECT COUNT(*) FROM catalog.outbox_messages WHERE id = ANY($1)) +
			(SELECT COUNT(*) FROM catalog.inbox_messages WHERE id = ANY($1)) +
			(SELECT COUNT(*) FROM catalog.outbox_message_consumers WHERE outbox_message_id = ANY($1)) +
			(SELECT COUNT(*) FROM catalog.inbox_message_consumers WHERE inbox_message_id = ANY($1))`,
			[]uuid.UUID{expiredOutbox, freshOutbox, pending, expiredInbox, freshInbox}).Scan(&remaining)
		if remaining != 3 {
			t.Fatalf("expected only the fresh and pending messages left, got %d rows", remaining)
		}
		_, _ = pool.Exec(ctx, "DELETE FROM catalog.outbox_messages WHERE id = ANY($1)", []uuid.UUID{freshOutbox, pending})
	})

	// Subscribers keep the profile with the newest event timestamp, so the timestamp has to follow the order
	// in which updates of one user commit: it is read after the user's row is locked.
	t.Run("ProfileUpdateReadsItsTimestampUnderTheRowLock", func(t *testing.T) {
		var buyerID uuid.UUID
		if err := pool.QueryRow(ctx, "SELECT id FROM users.users WHERE email = 'buyer@example.com'").Scan(&buyerID); err != nil {
			t.Fatalf("read the buyer: %v", err)
		}
		// Another transaction holds the row, as an update of the same user that started first would.
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(ctx) }()
		if _, err := tx.Exec(ctx, "SELECT id FROM users.users WHERE id = $1 FOR UPDATE", buyerID); err != nil {
			t.Fatal(err)
		}
		status := make(chan int, 1)
		go func() {
			status <- doJSON(t, app.Handler, http.MethodPut, "/api/users/me/profile", w.buyer, map[string]string{
				"firstName": "Riley", "lastName": "Locked",
			}).Code
		}()
		waitUntil(t, 10*time.Second, func() bool {
			var waiting int
			_ = pool.QueryRow(ctx, `SELECT COUNT(*)::int FROM pg_stat_activity
				WHERE wait_event_type = 'Lock' AND query LIKE '%FROM users.users%FOR UPDATE'`).Scan(&waiting)
			return waiting == 1
		}, "the profile update to wait for the user's row lock")
		released := time.Now().UTC()
		if err := tx.Commit(ctx); err != nil {
			t.Fatal(err)
		}
		if code := <-status; code != http.StatusNoContent {
			t.Fatalf("expected 204 profile update, got %d", code)
		}

		var email, occurredOnText string
		if err := pool.QueryRow(ctx, `
			SELECT content->>'email', content->>'occurredOnUtc' FROM users.outbox_messages
			WHERE type = 'UserProfileUpdatedDomainEvent.v1' AND content->>'userId' = $1 AND content->>'lastName' = 'Locked'`,
			buyerID.String()).Scan(&email, &occurredOnText); err != nil {
			t.Fatalf("read the profile-updated event: %v", err)
		}
		if email != "buyer@example.com" {
			t.Fatalf("expected the event to carry the user's email, got %q", email)
		}
		occurredOn, err := time.Parse(time.RFC3339Nano, occurredOnText)
		if err != nil || occurredOn.Before(released) {
			t.Fatalf("the event timestamp %q was read before the row lock was granted (released at %s): %v", occurredOnText, released, err)
		}

		flushAllOutboxesAndBus(t, ctx, app)
		var lastName string
		var profileUpdatedAt time.Time
		if err := pool.QueryRow(ctx, "SELECT last_name, profile_updated_at_utc FROM orders.customers WHERE id = $1", buyerID).
			Scan(&lastName, &profileUpdatedAt); err != nil {
			t.Fatalf("read the customer: %v", err)
		}
		if lastName != "Locked" || !profileUpdatedAt.Equal(occurredOn.Truncate(time.Microsecond)) {
			t.Fatalf("expected the customer to hold the update of %s, got %q updated at %s", occurredOn, lastName, profileUpdatedAt)
		}
	})

	t.Run("CustomersCannotReadInventoryMovements", func(t *testing.T) {
		if rec := doJSON(t, app.Handler, http.MethodGet, "/api/inventory/movements", w.buyer, nil); rec.Code != http.StatusForbidden {
			t.Fatalf("expected 403, got %d", rec.Code)
		}
	})
}

// TestRowLocksUniqueRacesAndLimits covers the locked Catalog and role-change commands, unique-index races that
// must answer 409, the request body limit, price and currency defaults, and stock rejections of many lines.
func TestRowLocksUniqueRacesAndLimits(t *testing.T) {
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
	flushAllOutboxesAndBus(t, ctx, app)
	w := newFaultWorkload(t, ctx, app)

	productStatus := func(id string) (string, string, string) {
		var p struct {
			Status    string          `json:"status"`
			Currency  string          `json:"currency"`
			UnitPrice json.RawMessage `json:"unitPrice"`
		}
		_ = json.Unmarshal(doJSON(t, app.Handler, http.MethodGet, "/api/catalog/products/"+id, "", nil).Body.Bytes(), &p)
		return p.Status, p.Currency, string(p.UnitPrice)
	}

	t.Run("CatalogCommandsWaitForTheProductRowLock", func(t *testing.T) {
		productID := w.createProduct(0)
		// A discontinue that started first holds the row and commits while the price update waits for it.
		code := whileHolding(t, ctx, pool, "%FROM catalog.products%FOR UPDATE",
			[]string{fmt.Sprintf("UPDATE catalog.products SET status = 'Discontinued' WHERE id = '%s'", productID)},
			func() int {
				return doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+productID+"/price", w.catalog,
					map[string]any{"unitPrice": 99.99}).Code
			})
		if code != http.StatusBadRequest {
			t.Fatalf("a price update after a discontinue must be refused, got %d", code)
		}
		if status, _, price := productStatus(productID); status != "Discontinued" || price != "12.50" {
			t.Fatalf("expected the product to stay discontinued at 12.50, got %s at %s", status, price)
		}
	})

	t.Run("RoleChangeLocksTheUserAndWritesOnlyRoles", func(t *testing.T) {
		email := "role-" + short() + "@example.com"
		reg := doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
			"email": email, "password": "Passw0rd!", "firstName": "Ada", "lastName": "Before",
		})
		userID := w.id(reg.Body.Bytes(), "userId")
		if reg.Code != http.StatusCreated || userID == "" {
			t.Fatalf("register: %d %s", reg.Code, reg.Body.String())
		}
		// A profile update that started first holds the row and commits a new name while the role change waits.
		code := whileHolding(t, ctx, pool, "%FROM users.users%FOR UPDATE",
			[]string{fmt.Sprintf("UPDATE users.users SET last_name = 'After' WHERE id = '%s'", userID)},
			func() int {
				return doJSON(t, app.Handler, http.MethodPut, "/api/users/"+userID+"/role", w.admin,
					map[string]string{"roleName": "WarehouseOperator"}).Code
			})
		if code != http.StatusNoContent {
			t.Fatalf("expected 204 role change, got %d", code)
		}
		var lastName, role string
		if err := pool.QueryRow(ctx, `SELECT u.last_name, r.role_name FROM users.users u
			JOIN users.user_roles r ON r.user_id = u.id WHERE u.id = $1`, userID).Scan(&lastName, &role); err != nil {
			t.Fatal(err)
		}
		if lastName != "After" || role != "WarehouseOperator" {
			t.Fatalf("expected the new name and the new role, got %q and %q", lastName, role)
		}
	})

	t.Run("UniqueIndexRacesAnswerConflict", func(t *testing.T) {
		now := time.Now().UTC()
		slug := "race-" + short()
		code := whileHolding(t, ctx, pool, "%INSERT INTO catalog.categories%",
			[]string{fmt.Sprintf(`INSERT INTO catalog.categories (id, slug, name, description, created_at_utc)
				VALUES ('%s', '%s', 'Held', '', '%s')`, uuid.New(), slug, now.Format(time.RFC3339Nano))},
			func() int {
				return doJSON(t, app.Handler, http.MethodPost, "/api/catalog/categories", w.catalog,
					map[string]string{"slug": slug, "name": "Race"}).Code
			})
		if code != http.StatusConflict {
			t.Fatalf("a category slug taken concurrently must answer 409, got %d", code)
		}

		sku := "RACE-" + strings.ToUpper(short())
		code = whileHolding(t, ctx, pool, "%INSERT INTO catalog.products%",
			[]string{fmt.Sprintf(`INSERT INTO catalog.products (id, category_id, sku, name, description, unit_price, currency,
				weight_grams, status, created_at_utc, updated_at_utc)
				VALUES ('%s', '%s', '%s', 'Held', '', 1, 'USD', 1, 'Draft', '%[4]s', '%[4]s')`,
				uuid.New(), w.categoryID, sku, now.Format(time.RFC3339Nano))},
			func() int {
				return doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
					"categoryId": w.categoryID, "sku": sku, "name": "Race", "unitPrice": 1, "weightGrams": 1,
				}).Code
			})
		if code != http.StatusConflict {
			t.Fatalf("a SKU taken concurrently must answer 409, got %d", code)
		}

		email := "race-" + short() + "@example.com"
		code = whileHolding(t, ctx, pool, "%INSERT INTO users.users%",
			[]string{heldUserSQL(uuid.New(), email, "local:"+short(), now)},
			func() int {
				return doJSON(t, app.Handler, http.MethodPost, "/api/users/register", "", map[string]string{
					"email": email, "password": "Passw0rd!", "firstName": "Race", "lastName": "Twin",
				}).Code
			})
		if code != http.StatusConflict {
			t.Fatalf("an email registered concurrently must answer 409, got %d", code)
		}
	})

	t.Run("ConcurrentFirstSignInProvisionsOneUser", func(t *testing.T) {
		identity := "oidc:" + short()
		holderID := uuid.New()
		var provisioned auth.UserPermissions
		var provisionErr error
		whileHolding(t, ctx, pool, "%INSERT INTO users.users%",
			[]string{
				heldUserSQL(holderID, "first-"+short()+"@example.com", identity, time.Now().UTC()),
				fmt.Sprintf("INSERT INTO users.user_roles (user_id, role_name) VALUES ('%s', 'Customer')", holderID),
			},
			func() int {
				res, err := app.Users.PermissionService.GetOrProvisionExternalUser(ctx, auth.ExternalIdentity{
					IdentityID: identity, Email: "second-" + short() + "@example.com", FirstName: "Grace", LastName: "Hopper",
				})
				provisionErr = err
				if err == nil && res.IsSuccess() {
					provisioned = res.Value()
				}
				return 0
			})
		if provisionErr != nil || provisioned.UserID != holderID {
			t.Fatalf("expected the user provisioned first (%s), got %s, %v", holderID, provisioned.UserID, provisionErr)
		}
	})

	t.Run("OversizedBodyIsRefusedWith413", func(t *testing.T) {
		body := `{"email":"` + strings.Repeat("a", 2<<20) + `@example.com","password":"x"}`
		req := httptest.NewRequest(http.MethodPost, "/api/users/login", bytes.NewReader([]byte(body)))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		app.Handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusRequestEntityTooLarge || !strings.Contains(rec.Body.String(), "Request.TooLarge") {
			t.Fatalf("expected 413 Request.TooLarge, got %d %s", rec.Code, rec.Body.String())
		}
		long := doJSON(t, app.Handler, http.MethodPost, "/api/users/login", "", map[string]string{
			"email": strings.Repeat("a", 300) + "@example.com", "password": strings.Repeat("p", 200),
		})
		if long.Code != http.StatusBadRequest || !strings.Contains(long.Body.String(), "Email.MaxLength") ||
			!strings.Contains(long.Body.String(), "Password.MaxLength") {
			t.Fatalf("expected 400 with length errors for oversized credentials, got %d %s", long.Code, long.Body.String())
		}
	})

	t.Run("CurrencyDefaultsToUSDAndSubCentPricesAreRefused", func(t *testing.T) {
		rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
			"categoryId": w.categoryID, "sku": "USD-" + short(), "name": "No currency", "unitPrice": 10, "weightGrams": 1,
		})
		id := w.id(rec.Body.Bytes(), "productId")
		if rec.Code != http.StatusCreated {
			t.Fatalf("an omitted currency must default, got %d %s", rec.Code, rec.Body.String())
		}
		if _, currency, price := productStatus(id); currency != "USD" || price != "10.00" {
			t.Fatalf("expected USD 10.00, got %s %s", currency, price)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
			"categoryId": w.categoryID, "sku": "EMP-" + short(), "name": "Empty currency", "unitPrice": 10, "currency": "", "weightGrams": 1,
		}); rec.Code != http.StatusBadRequest {
			t.Fatalf("an explicit empty currency must be refused, got %d", rec.Code)
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/catalog/products", w.catalog, map[string]any{
			"categoryId": w.categoryID, "sku": "SUB-" + short(), "name": "Sub cent", "unitPrice": 0.004, "weightGrams": 1,
		}); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "UnitPrice.GreaterThan") {
			t.Fatalf("a price that rounds to 0.00 must be a 400, got %d %s", rec.Code, rec.Body.String())
		}
		if rec := doJSON(t, app.Handler, http.MethodPut, "/api/catalog/products/"+id+"/price", w.catalog,
			map[string]any{"unitPrice": 0.004}); rec.Code != http.StatusBadRequest {
			t.Fatalf("a price update that rounds to 0.00 must be a 400, got %d", rec.Code)
		}
	})

	t.Run("StockRejectionOfManyLinesIsStored", func(t *testing.T) {
		items := make([]map[string]any, 0, 30)
		for range 30 {
			items = append(items, map[string]any{"productId": w.createProduct(0), "quantity": 5})
		}
		w.flush()
		rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", w.buyer, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": items,
		})
		orderID := w.id(rec.Body.Bytes(), "orderId")
		if rec.Code != http.StatusCreated {
			t.Fatalf("place order: %d %s", rec.Code, rec.Body.String())
		}
		var order struct {
			Status          string `json:"status"`
			RejectionReason string `json:"rejectionReason"`
		}
		waitUntil(t, 20*time.Second, func() bool {
			w.flush()
			_ = json.Unmarshal(doJSON(t, app.Handler, http.MethodGet, "/api/orders/"+orderID, w.buyer, nil).Body.Bytes(), &order)
			return order.Status == "StockRejected"
		}, "the order to be rejected for stock")
		if !strings.HasSuffix(order.RejectionReason, "more lines cannot be reserved.") || len([]rune(order.RejectionReason)) > 1000 {
			t.Fatalf("expected a summarised rejection reason, got %q", order.RejectionReason)
		}

		tooMany := make([]map[string]any, 101)
		for i := range tooMany {
			tooMany[i] = map[string]any{"productId": uuid.NewString(), "quantity": 1}
		}
		if rec := doJSON(t, app.Handler, http.MethodPost, "/api/orders", w.buyer, map[string]any{
			"shippingStreet": "1 Main", "shippingCity": "Austin", "shippingCountry": "USA", "shippingPostalCode": "78701",
			"items": tooMany,
		}); rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "Items.MaxLength") {
			t.Fatalf("an order of 101 lines must be refused, got %d %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("WorkersStopBeforeThePoolCloses", func(t *testing.T) {
		cancel()
		stopped := make(chan struct{})
		go func() {
			app.waitForWorkers(5 * time.Second)
			close(stopped)
		}()
		select {
		case <-stopped:
		case <-time.After(15 * time.Second):
			t.Fatal("the outbox workers and telemetry did not stop after the application context was cancelled")
		}
	})
}

func heldUserSQL(id uuid.UUID, email, identityID string, now time.Time) string {
	return fmt.Sprintf(`INSERT INTO users.users (id, email, first_name, last_name, password_hash, identity_id, is_active, created_at_utc)
		VALUES ('%s', '%s', 'Held', 'Row', NULL, '%s', true, '%s')`, id, email, identityID, now.Format(time.RFC3339Nano))
}

// whileHolding runs statements in a transaction that another request must wait for, starts request, waits until
// a statement matching waitingQuery is blocked on a lock, commits, and returns the request's result.
func whileHolding(t *testing.T, ctx context.Context, pool *pgxpool.Pool, waitingQuery string, statements []string, request func() int) int {
	t.Helper()
	tx, err := pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	for _, sql := range statements {
		if _, err := tx.Exec(ctx, sql); err != nil {
			t.Fatalf("%s: %v", sql, err)
		}
	}
	result := make(chan int, 1)
	go func() { result <- request() }()
	waitUntil(t, 10*time.Second, func() bool {
		var waiting int
		_ = pool.QueryRow(ctx, `SELECT COUNT(*)::int FROM pg_stat_activity
			WHERE wait_event_type = 'Lock' AND query LIKE $1`, waitingQuery).Scan(&waiting)
		return waiting == 1
	}, "a request to wait for the held row ("+waitingQuery+")")
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	return <-result
}
