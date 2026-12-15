package unit_test

import (
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
	invcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
	shpcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/contracts"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
	userscontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/contracts"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
)

func TestUsersAggregateInvariants(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

	for _, name := range []string{"Admin", "CatalogManager", "WarehouseOperator", "Customer"} {
		if _, ok := usersdomain.RoleFromName(name); !ok {
			t.Fatalf("expected RoleFromName(%q) to succeed", name)
		}
	}
	if _, ok := usersdomain.RoleFromName("UnknownRole"); ok {
		t.Fatal("expected unknown role to fail")
	}
	if usersdomain.ErrUserNotFound(uuid.New()).Code != "Users.NotFound" {
		t.Fatal("unexpected ErrUserNotFound code")
	}
	if usersdomain.ErrInvalidRole("Bad").Code != "Users.InvalidRole" {
		t.Fatal("unexpected ErrInvalidRole code")
	}

	if bad := usersdomain.CreateUser("   ", "A", "B", "H", usersdomain.RoleCustomer, now); bad.IsSuccess() {
		t.Fatal("expected blank email to fail")
	}

	res := usersdomain.CreateUser("  Admin@Example.COM ", " Elena ", " Vance ", "HASH-SALT", usersdomain.RoleAdmin, now)
	if res.IsFailure() {
		t.Fatalf("unexpected failure creating user: %v", res.Error())
	}
	u := res.Value()
	if u.Email != "admin@example.com" || u.FirstName != "Elena" || len(u.DomainEvents()) != 1 {
		t.Fatalf("unexpected user state: %+v", u)
	}
	u.ClearDomainEvents()

	// Unchanged profile should not raise domain event.
	if r := u.UpdateProfile("Elena", "Vance", now); r.IsFailure() || len(u.DomainEvents()) != 0 {
		t.Fatal("unchanged profile should not emit UserProfileUpdatedDomainEvent")
	}

	// Changed profile raises UserProfileUpdatedDomainEvent.
	if r := u.UpdateProfile("Elena", "Kowalski", now); r.IsFailure() || len(u.DomainEvents()) != 1 {
		t.Fatal("expected UserProfileUpdatedDomainEvent when profile changes")
	}
	// The event carries the user's email and the time of the update, for subscribers that keep the newest profile.
	profileUpdated, ok := u.DomainEvents()[0].(usersdomain.UserProfileUpdatedDomainEvent)
	if !ok || profileUpdated.Email != "admin@example.com" || profileUpdated.LastName != "Kowalski" || !profileUpdated.OccurredAtUTC.Equal(now) {
		t.Fatalf("unexpected profile-updated event: %+v", u.DomainEvents()[0])
	}

	u.SetSingleRole(usersdomain.RoleCatalogManager)
	if len(u.Roles) != 1 || u.Roles[0] != usersdomain.RoleCatalogManager {
		t.Fatalf("unexpected roles: %+v", u.Roles)
	}

	// External identity creation & linking
	if bad := usersdomain.CreateUserFromExternalIdentity(" ", "a@b.io", "A", "B", usersdomain.RoleCustomer, now); bad.IsSuccess() {
		t.Fatal("expected blank external identity to fail")
	}
	if bad := usersdomain.CreateUserFromExternalIdentity("ext-1", " ", "A", "B", usersdomain.RoleCustomer, now); bad.IsSuccess() {
		t.Fatal("expected blank email on external user to fail")
	}
	extRes := usersdomain.CreateUserFromExternalIdentity(" ext-1 ", "Ext@Example.COM", "Ext", "User", usersdomain.RoleCustomer, now)
	if extRes.IsFailure() || extRes.Value().IdentityID != "ext-1" || extRes.Value().PasswordHash != nil {
		t.Fatalf("unexpected external user: %+v", extRes)
	}
	u.LinkExternalIdentity("   ")
	prevID := u.IdentityID
	u.LinkExternalIdentity("  oidc-sub-99 ")
	if u.IdentityID != "oidc-sub-99" || u.IdentityID == prevID {
		t.Fatalf("LinkExternalIdentity did not update identity: %s", u.IdentityID)
	}
}

func TestCatalogProductLifecycleInvariants(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	catID := uuid.New()

	if catdomain.ErrCategoryNotFound(catID).Code != "Catalog.CategoryNotFound" ||
		catdomain.ErrProductNotFound(catID).Code != "Catalog.ProductNotFound" ||
		catdomain.ErrDuplicateSKU("SKU").Code != "Catalog.DuplicateSku" {
		t.Fatal("unexpected catalog error codes")
	}

	if badCat := catdomain.CreateCategory(" ", "Name", "Desc", now); badCat.IsSuccess() {
		t.Fatal("expected blank category slug to fail")
	}
	goodCat := catdomain.CreateCategory(" Compute ", " Compute ", " Desc ", now)
	if goodCat.IsFailure() || goodCat.Value().Slug != "compute" {
		t.Fatalf("unexpected category: %+v", goodCat)
	}

	if bad := catdomain.CreateDraftProduct(catID, "SKU-1", "Test", "", domain.MustMoney("0"), "USD", 100, now); bad.IsSuccess() {
		t.Fatal("expected non-positive unit price to fail")
	}

	// Test clamping defaults (empty currency -> USD, weight<1 -> 1)
	clampedRes := catdomain.CreateDraftProduct(catID, " sku-clamp ", "Clamp", "Desc", domain.MustMoney("10.0"), " ", 0, now)
	if clampedRes.IsFailure() {
		t.Fatalf("CreateDraftProduct clamped failed: %v", clampedRes.Error())
	}
	cp := clampedRes.Value()
	if cp.Currency != "USD" || cp.WeightGrams != 1 {
		t.Fatalf("unexpected clamped product: %+v", cp)
	}
	// UpdateDetails clamping weight < 1 and draft price change (no event) and draft discontinue (no event)
	if r := cp.UpdateDetails("Clamp 2", "D2", 0, now); r.IsFailure() || cp.WeightGrams != 1 {
		t.Fatalf("UpdateDetails failed: %+v", cp)
	}
	if r := cp.UpdatePrice(domain.MustMoney("10.0"), now); r.IsFailure() || len(cp.DomainEvents()) != 0 {
		t.Fatal("same price should be a no-op")
	}
	if r := cp.UpdatePrice(domain.MustMoney("12.0"), now); r.IsFailure() || len(cp.DomainEvents()) != 0 {
		t.Fatal("draft price update should not raise domain event")
	}
	if r := cp.UpdatePrice(domain.MustMoney("-1"), now); r.IsSuccess() {
		t.Fatal("negative price update should fail")
	}
	if r := cp.Discontinue(now); r.IsFailure() || len(cp.DomainEvents()) != 0 {
		t.Fatal("discontinuing draft should not raise domain event")
	}
	if r := cp.Discontinue(now); r.IsSuccess() {
		t.Fatal("discontinuing already discontinued product should fail")
	}
	if r := cp.Publish(now); r.IsSuccess() {
		t.Fatal("publishing discontinued product should fail")
	}
	if r := cp.UpdateDetails("X", "Y", 10, now); r.IsSuccess() {
		t.Fatal("updating details of discontinued product should fail")
	}

	// Zero-price publish guard
	draftZeroPrice := &catdomain.Product{Status: catdomain.ProductStatusDraft, UnitPrice: domain.MustMoney("0")}
	if r := draftZeroPrice.Publish(now); r.IsSuccess() {
		t.Fatal("publishing zero-price product should fail")
	}

	draftRes := catdomain.CreateDraftProduct(catID, " sku-blade ", "Blade", "Desc", domain.MustMoney("4250.556"), "usd", 5000, now)
	if draftRes.IsFailure() {
		t.Fatalf("CreateDraftProduct failed: %v", draftRes.Error())
	}
	p := draftRes.Value()
	if p.Status != catdomain.ProductStatusDraft || !p.UnitPrice.Equal(domain.MustMoney("4250.56")) || p.SKU != "SKU-BLADE" {
		t.Fatalf("unexpected draft product fields: %+v", p)
	}

	if pub := p.Publish(now); pub.IsFailure() || p.Status != catdomain.ProductStatusActive {
		t.Fatalf("Publish failed: %v", pub.Error())
	}
	if dupPub := p.Publish(now); dupPub.IsSuccess() {
		t.Fatal("expected publishing already-active product to return conflict")
	}
	p.ClearDomainEvents()

	if pr := p.UpdatePrice(domain.MustMoney("4500.00"), now); pr.IsFailure() || len(p.DomainEvents()) != 1 {
		t.Fatal("expected active product price change to emit ProductPriceUpdatedDomainEvent")
	}
	p.ClearDomainEvents()

	if disc := p.Discontinue(now); disc.IsFailure() || p.Status != catdomain.ProductStatusDiscontinued || len(p.DomainEvents()) != 1 {
		t.Fatal("expected discontinuing active product to emit ProductDiscontinuedDomainEvent")
	}
	if modErr := p.UpdatePrice(domain.MustMoney("4000"), now); modErr.IsSuccess() {
		t.Fatal("expected modifying discontinued product to fail")
	}
}

func TestInventoryStockReservationLowStockReleaseAndCommit(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)

	if invdomain.ErrStockItemNotFound(uuid.New()).Code != "Inventory.StockItemNotFound" {
		t.Fatal("unexpected ErrStockItemNotFound code")
	}

	zeroItem, nilMv := invdomain.ProvisionStockItem(uuid.New(), "zero-sku", "Zero", -3, -1, now)
	if nilMv != nil || zeroItem.QuantityOnHand != 0 || zeroItem.ReorderThreshold != 0 {
		t.Fatalf("unexpected zero-provisioned item: %+v", zeroItem)
	}

	item, initMv := invdomain.ProvisionStockItem(uuid.New(), "gpu-h200", "GPU Accelerator", 5, 2, now)
	if initMv == nil || item.AvailableQuantity() != 5 {
		t.Fatalf("unexpected provisioned item: %+v", item)
	}

	// Restock validation & default reference
	if r := item.Restock(0, "", now); r.IsSuccess() {
		t.Fatal("expected non-positive restock to fail")
	}
	if r := item.Restock(2, "   ", now); r.IsFailure() || r.Value().Reference != "Manual warehouse restock" || item.QuantityOnHand != 7 {
		t.Fatalf("unexpected restock result: %+v", r)
	}

	// Adjust validation, negative reorder threshold clamp, default reason
	if r := item.Adjust(-10, nil, "shrink", now); r.IsSuccess() {
		t.Fatal("expected negative onHand below reserved to fail")
	}
	negRT := -5
	if r := item.Adjust(-2, &negRT, "   ", now); r.IsFailure() || item.QuantityOnHand != 5 || item.ReorderThreshold != 0 || r.Value().Reference != "Inventory cycle count adjustment" {
		t.Fatalf("unexpected adjust result: %+v", r)
	}
	posRT := 2
	if r := item.Adjust(0, &posRT, "set threshold", now); r.IsFailure() || item.ReorderThreshold != 2 {
		t.Fatalf("unexpected threshold adjust: %+v", r)
	}

	if badQty := item.Reserve(0, "ORD-1", now); badQty.IsSuccess() {
		t.Fatal("expected non-positive reserve to fail")
	}
	if over := item.Reserve(6, "ORD-20261203-AAAAAAAA", now); over.IsSuccess() {
		t.Fatal("expected reserving more than available quantity to fail")
	}

	resMv := item.Reserve(3, "ORD-20261203-AAAAAAAA", now)
	if resMv.IsFailure() {
		t.Fatalf("Reserve failed: %v", resMv.Error())
	}
	if item.AvailableQuantity() != 2 || item.QuantityReserved != 3 {
		t.Fatalf("unexpected quantities after reserve: onHand=%d reserved=%d", item.QuantityOnHand, item.QuantityReserved)
	}
	if len(item.DomainEvents()) != 1 {
		t.Fatal("expected LowStockDetectedDomainEvent when available (2) <= threshold (2)")
	}

	// Release negative & clamped
	if negRel := item.ReleaseReservation(-1, "ORD-1", now); negRel.QuantityDelta != 0 {
		t.Fatal("expected negative release to clamp to 0")
	}
	relMv := item.ReleaseReservation(1, "ORD-20261203-AAAAAAAA", now)
	if relMv.QuantityDelta != 1 || item.QuantityReserved != 2 || item.AvailableQuantity() != 3 {
		t.Fatalf("unexpected state after release: %+v", item)
	}
	// Release over reserved clamps to reserved
	extraItem, _ := invdomain.ProvisionStockItem(uuid.New(), "extra", "Extra", 1, 0, now)
	extraItem.QuantityReserved = 2 // simulate edge where committed > onHand
	comClamp := extraItem.CommitDispatch(5, "SHP-CLAMP", now)
	if comClamp.QuantityDelta != -2 || extraItem.QuantityOnHand != 0 || extraItem.QuantityReserved != 0 {
		t.Fatalf("unexpected clamped commit: %+v %+v", comClamp, extraItem)
	}
	if negCom := extraItem.CommitDispatch(-1, "SHP-NEG", now); negCom.QuantityDelta != 0 {
		t.Fatal("expected negative commit to clamp to 0")
	}
	extraItem.QuantityReserved = 1
	relClamp := extraItem.ReleaseReservation(5, "ORD-CLAMP", now)
	if relClamp.QuantityDelta != 1 || extraItem.QuantityReserved != 0 {
		t.Fatalf("unexpected clamped release: %+v", relClamp)
	}

	comMv := item.CommitDispatch(2, "SHP-20261203-BBBBBBBB", now)
	if comMv.QuantityDelta != -2 || item.QuantityReserved != 0 || item.QuantityOnHand != 3 {
		t.Fatalf("unexpected state after dispatch commit: %+v", item)
	}

	item.MarkDiscontinued(now)
	if r := item.Restock(5, "ref", now); r.IsSuccess() {
		t.Fatal("expected restocking discontinued item to fail")
	}

	// Reservation aggregate transitions
	resv := invdomain.CreateReservedReservation(uuid.New(), "ORD-1", "Rec", "St", "City", "US", "10001", []invdomain.ReservedLineSnapshot{
		{ProductID: item.ProductID, SKU: item.SKU, ProductName: item.ProductName, Quantity: 1},
	}, now, nil)
	// A released reservation can still be committed once: the shipment left after the order was cancelled.
	if !resv.MarkReleased(now) || resv.MarkReleased(now) || !resv.MarkCommitted(now) || resv.MarkCommitted(now) {
		t.Fatal("unexpected MarkReleased / MarkCommitted transition")
	}
	resv2 := invdomain.CreateReservedReservation(uuid.New(), "ORD-2", "Rec", "St", "City", "US", "10001", nil, now, nil)
	if !resv2.MarkCommitted(now) || resv2.MarkCommitted(now) {
		t.Fatal("unexpected MarkCommitted transition")
	}
	rej := invdomain.CreateRejectedReservation(uuid.New(), "ORD-3", "Rec", "St", "City", "US", "10001", "out of stock", now)
	if rej.Status != invdomain.ReservationStatusRejected || len(rej.DomainEvents()) != 1 {
		t.Fatalf("unexpected rejected reservation: %+v", rej)
	}
}

func TestOrdersAndShipmentsStateTransitions(t *testing.T) {
	now := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	pid := uuid.New()

	if orddomain.ErrOrderNotFound(pid).Code != "Orders.NotFound" ||
		orddomain.ErrCustomerNotFound(pid).Code != "Orders.CustomerNotFound" ||
		orddomain.ErrProductUnavailable(pid).Code != "Orders.ProductUnavailable" {
		t.Fatal("unexpected orders error codes")
	}

	cust := orddomain.CreateCustomer(uuid.New(), " Buyer@Example.COM ", " Liam ", " O'Connor ", now)
	if cust.FullName() != "Liam O'Connor" {
		t.Fatalf("unexpected FullName: %q", cust.FullName())
	}
	cust.UpdateName(" Nora ", " Lin ")
	if cust.FullName() != "Nora Lin" {
		t.Fatalf("unexpected updated FullName: %q", cust.FullName())
	}

	if emptyOrd := orddomain.CreateOrder(cust.ID, cust.FullName(), "", cust.Email, "St", "City", "US", "10001", "USD", nil, nil, now); emptyOrd.IsSuccess() {
		t.Fatal("expected empty order to fail")
	}

	ordRes := orddomain.CreateOrder(
		cust.ID,
		"Liam O'Connor",
		"", // fallback recipient name to customer name
		"buyer@example.com",
		"742 Evergreen Terrace",
		"Austin",
		"USA",
		"78701",
		"USD",
		[]orddomain.OrderLineSnapshot{
			{ProductID: pid, SKU: "OPT-QSFP-DD", ProductName: "Transceiver", Quantity: 3, UnitPrice: domain.MustMoney("390.00")},
		},
		nil,
		now,
	)
	if ordRes.IsFailure() {
		t.Fatalf("CreateOrder failed: %v", ordRes.Error())
	}
	ord := ordRes.Value()
	if !strings.HasPrefix(ord.OrderNumber, "ORD-20261203-") || !ord.TotalAmount.Equal(domain.MustMoney("1170.00")) {
		t.Fatalf("unexpected order number or total: %+v", ord)
	}

	ord.ConfirmStock(now)
	ord.ConfirmStock(now)             // idempotent no-op when not PendingStock
	ord.RejectNoStock("ignored", now) // no-op when not PendingStock
	if ord.Status != orddomain.OrderStatusConfirmed {
		t.Fatalf("expected Confirmed status, got %s", ord.Status)
	}

	// Rejection & cancellation on fresh orders
	rejOrd := orddomain.CreateOrder(cust.ID, "Liam", "Rec", "b@o.io", "St", "City", "US", "1", "USD", []orddomain.OrderLineSnapshot{{ProductID: pid, SKU: "S", ProductName: "P", Quantity: 1, UnitPrice: domain.MustMoney("10")}}, nil, now).Value()
	rejOrd.RejectNoStock("no stock", now)
	if rejOrd.Status != orddomain.OrderStatusStockRejected || rejOrd.RejectionReason == nil {
		t.Fatalf("expected StockRejected, got %+v", rejOrd)
	}
	rejOrd.MarkShipped("DHL", "TRK-1", now) // no-op for rejected
	if rejOrd.Status != orddomain.OrderStatusStockRejected {
		t.Fatal("expected MarkShipped on rejected order to be no-op")
	}
	rejOrd.MarkDelivered(now) // no-op for rejected
	if rejOrd.Status != orddomain.OrderStatusStockRejected {
		t.Fatal("expected MarkDelivered on rejected order to be no-op")
	}

	cancelOrd := orddomain.CreateOrder(cust.ID, "Liam", "Rec", "b@o.io", "St", "City", "US", "1", "USD", []orddomain.OrderLineSnapshot{{ProductID: pid, SKU: "S", ProductName: "P", Quantity: 1, UnitPrice: domain.MustMoney("10")}}, nil, now).Value()
	if r := cancelOrd.Cancel("   ", now); r.IsFailure() || cancelOrd.CancellationReason == nil || *cancelOrd.CancellationReason != "Customer requested cancellation" {
		t.Fatalf("expected default cancellation reason, got %+v", cancelOrd)
	}

	if shpdomain.ErrShipmentNotFound(pid).Code != "Shipments.NotFound" {
		t.Fatal("unexpected ErrShipmentNotFound code")
	}

	sh := shpdomain.CreateShipment(
		ord.ID,
		ord.OrderNumber,
		"Data Center Receiving",
		"742 Evergreen Terrace",
		"Austin",
		"USA",
		"78701",
		[]shpdomain.ShipmentItemInput{{ProductID: pid, SKU: "OPT-QSFP-DD", ProductName: "Transceiver", Quantity: 3}},
		now,
	)
	if !strings.HasPrefix(sh.ShipmentNumber, "SHP-20261203-") || sh.Status != shpdomain.ShipmentStatusPending {
		t.Fatalf("unexpected shipment initial state: %+v", sh)
	}
	// ConfirmDelivery before dispatch fails
	if r := sh.ConfirmDelivery(now); r.IsSuccess() {
		t.Fatal("expected ConfirmDelivery on Pending shipment to fail")
	}
	if r := sh.StartPicking(now); r.IsFailure() || sh.Status != shpdomain.ShipmentStatusPicking {
		t.Fatal("StartPicking failed")
	}
	// StartPicking twice fails
	if r := sh.StartPicking(now); r.IsSuccess() {
		t.Fatal("expected StartPicking on Picking shipment to fail")
	}
	if r := sh.MarkPacked(now); r.IsFailure() || sh.Status != shpdomain.ShipmentStatusPacked {
		t.Fatal("MarkPacked failed")
	}
	// MarkPacked twice fails
	if r := sh.MarkPacked(now); r.IsSuccess() {
		t.Fatal("expected MarkPacked on Packed shipment to fail")
	}
	if r := sh.Dispatch("", nil, now); r.IsFailure() || sh.Status != shpdomain.ShipmentStatusDispatched || *sh.Carrier != "DHL Express" {
		t.Fatal("Dispatch with empty carrier failed")
	}
	// Dispatch twice fails
	if r := sh.Dispatch("FedEx", nil, now); r.IsSuccess() {
		t.Fatal("expected Dispatch on Dispatched shipment to fail")
	}
	if sh.TrackingCode == nil || !strings.HasPrefix(*sh.TrackingCode, "TRK-") || len(*sh.TrackingCode) != 16 {
		t.Fatalf("expected auto-generated TRK-<12HEX> tracking code, got %v", sh.TrackingCode)
	}
	if cancelAfterDispatch := sh.CancelBeforeDispatch(now); cancelAfterDispatch.IsSuccess() {
		t.Fatal("expected cancelling already-dispatched shipment to fail")
	}
	if r := sh.ConfirmDelivery(now); r.IsFailure() || sh.Status != shpdomain.ShipmentStatusDelivered {
		t.Fatal("ConfirmDelivery failed")
	}

	// Shipment explicit tracking code + CancelBeforeDispatch idempotency
	sh2 := shpdomain.CreateShipment(uuid.New(), "ORD-X", "Rec", "St", "City", "US", "1", nil, now)
	trk := " fedex-123 "
	if r := sh2.Dispatch("FedEx", &trk, now); r.IsFailure() || *sh2.TrackingCode != "FEDEX-123" {
		t.Fatalf("expected uppercased tracking code, got %v", sh2.TrackingCode)
	}
	sh3 := shpdomain.CreateShipment(uuid.New(), "ORD-Y", "Rec", "St", "City", "US", "1", nil, now)
	if r := sh3.CancelBeforeDispatch(now); r.IsFailure() || sh3.Status != shpdomain.ShipmentStatusCancelled {
		t.Fatal("expected CancelBeforeDispatch on Pending to succeed")
	}
	if r := sh3.CancelBeforeDispatch(now); r.IsFailure() {
		t.Fatal("expected CancelBeforeDispatch on Cancelled to be idempotent success")
	}

	ord.MarkShipped(*sh.Carrier, *sh.TrackingCode, now)
	if cancelShipped := ord.Cancel("too late", now); cancelShipped.IsSuccess() {
		t.Fatal("expected cancelling shipped order to return 409 conflict")
	}
	ord.MarkDelivered(now)
	if ord.Status != orddomain.OrderStatusDelivered {
		t.Fatalf("expected Delivered order status, got %s", ord.Status)
	}
}

// TestOrderToleratesShipmentEventsInAnyOrder covers the saga transitions when shipment events are handled
// out of order, or before Orders handled the stock reservation.
func TestOrderToleratesShipmentEventsInAnyOrder(t *testing.T) {
	placedAt := time.Date(2026, 12, 3, 12, 0, 0, 0, time.UTC)
	later := placedAt.Add(time.Hour)
	latest := placedAt.Add(2 * time.Hour)
	newOrder := func(t *testing.T) *orddomain.Order {
		t.Helper()
		res := orddomain.CreateOrder(
			uuid.New(), "Liam O'Connor", "", "buyer@example.com", "742 Evergreen Terrace", "Austin", "USA", "78701", "USD",
			[]orddomain.OrderLineSnapshot{{ProductID: uuid.New(), SKU: "OPT-QSFP-DD", ProductName: "Transceiver", Quantity: 1, UnitPrice: domain.MustMoney("390.00")}},
			nil, placedAt,
		)
		if res.IsFailure() {
			t.Fatalf("CreateOrder failed: %v", res.Error())
		}
		order := res.Value()
		order.ClearDomainEvents()
		return order
	}
	expectState := func(t *testing.T, order *orddomain.Order, status orddomain.OrderStatus, carrier, trackingCode string, updatedAt time.Time) {
		t.Helper()
		if order.Status != status {
			t.Fatalf("expected status %s, got %s", status, order.Status)
		}
		if carrier == "" {
			if order.Carrier != nil || order.TrackingCode != nil {
				t.Fatalf("expected no carrier and no tracking code, got %v and %v", order.Carrier, order.TrackingCode)
			}
		} else if order.Carrier == nil || *order.Carrier != carrier || order.TrackingCode == nil || *order.TrackingCode != trackingCode {
			t.Fatalf("expected carrier %s and tracking code %s, got %v and %v", carrier, trackingCode, order.Carrier, order.TrackingCode)
		}
		if !order.UpdatedAtUTC.Equal(updatedAt) {
			t.Fatalf("expected updated timestamp %s, got %s", updatedAt, order.UpdatedAtUTC)
		}
		if len(order.DomainEvents()) != 0 {
			t.Fatalf("expected no domain events, got %d", len(order.DomainEvents()))
		}
	}

	t.Run("DeliveredThenDispatched", func(t *testing.T) {
		order := newOrder(t)
		order.ConfirmStock(placedAt)
		order.MarkDelivered(later)
		expectState(t, order, orddomain.OrderStatusDelivered, "", "", later)
		order.MarkShipped("DHL", "TRK-1", latest)
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
	})

	t.Run("DeliveredWhilePendingStockThenDispatchedThenStockConfirmed", func(t *testing.T) {
		order := newOrder(t)
		order.MarkDelivered(later)
		expectState(t, order, orddomain.OrderStatusDelivered, "", "", later)
		order.MarkShipped("DHL", "TRK-1", latest)
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
		order.ConfirmStock(latest.Add(time.Hour))
		order.RejectNoStock("late", latest.Add(time.Hour))
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
		if order.RejectionReason != nil {
			t.Fatalf("expected no rejection reason, got %q", *order.RejectionReason)
		}
	})

	t.Run("DispatchedThenDeliveredThenDispatchedAgain", func(t *testing.T) {
		order := newOrder(t)
		order.ConfirmStock(placedAt)
		order.MarkShipped("DHL", "TRK-1", later)
		expectState(t, order, orddomain.OrderStatusShipped, "DHL", "TRK-1", later)
		order.MarkDelivered(latest)
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
		order.MarkShipped("FedEx", "TRK-2", latest.Add(time.Hour))
		order.MarkDelivered(latest.Add(time.Hour))
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
	})

	t.Run("DispatchedWhilePendingStockThenDelivered", func(t *testing.T) {
		order := newOrder(t)
		order.MarkShipped("DHL", "TRK-1", later)
		expectState(t, order, orddomain.OrderStatusShipped, "DHL", "TRK-1", later)
		order.ConfirmStock(latest)
		expectState(t, order, orddomain.OrderStatusShipped, "DHL", "TRK-1", later)
		order.MarkDelivered(latest)
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
	})

	t.Run("FulfilmentStartedWhilePendingStock", func(t *testing.T) {
		order := newOrder(t)
		order.MarkFulfilmentStarted(later)
		if order.FulfilmentStartedAtUTC == nil || !order.FulfilmentStartedAtUTC.Equal(later) {
			t.Fatalf("expected the fulfilment timestamp %s, got %v", later, order.FulfilmentStartedAtUTC)
		}
		expectState(t, order, orddomain.OrderStatusPendingStock, "", "", later)
		if res := order.Cancel("Changed my mind", latest); !res.IsFailure() || res.Error().Code != orddomain.ErrFulfilmentStarted.Code {
			t.Fatalf("expected the cancel to be refused with %s, got %+v", orddomain.ErrFulfilmentStarted.Code, res)
		}
		expectState(t, order, orddomain.OrderStatusPendingStock, "", "", later)
		order.ConfirmStock(latest)
		expectState(t, order, orddomain.OrderStatusConfirmed, "", "", latest)
		order.MarkFulfilmentStarted(latest.Add(time.Hour))
		if order.FulfilmentStartedAtUTC == nil || !order.FulfilmentStartedAtUTC.Equal(later) {
			t.Fatalf("expected the fulfilment timestamp to stay %s, got %v", later, order.FulfilmentStartedAtUTC)
		}
		expectState(t, order, orddomain.OrderStatusConfirmed, "", "", latest)
	})

	t.Run("FulfilmentStartedIsIgnoredOnceShippedOrDelivered", func(t *testing.T) {
		order := newOrder(t)
		order.ConfirmStock(placedAt)
		order.MarkShipped("DHL", "TRK-1", later)
		order.MarkFulfilmentStarted(latest)
		order.MarkDelivered(latest)
		order.MarkFulfilmentStarted(latest.Add(time.Hour))
		if order.FulfilmentStartedAtUTC != nil {
			t.Fatalf("expected no fulfilment timestamp, got %s", order.FulfilmentStartedAtUTC)
		}
		expectState(t, order, orddomain.OrderStatusDelivered, "DHL", "TRK-1", latest)
	})

	t.Run("CancelledAndStockRejectedIgnoreShipmentEvents", func(t *testing.T) {
		cancelled := newOrder(t)
		if res := cancelled.Cancel("Changed my mind", later); res.IsFailure() {
			t.Fatalf("Cancel failed: %v", res.Error())
		}
		cancelled.ClearDomainEvents()
		rejected := newOrder(t)
		rejected.RejectNoStock("no stock", later)
		for status, order := range map[orddomain.OrderStatus]*orddomain.Order{
			orddomain.OrderStatusCancelled:     cancelled,
			orddomain.OrderStatusStockRejected: rejected,
		} {
			order.MarkFulfilmentStarted(latest)
			order.MarkShipped("DHL", "TRK-1", latest)
			order.MarkDelivered(latest)
			if order.FulfilmentStartedAtUTC != nil {
				t.Fatalf("%s: expected no fulfilment timestamp, got %s", status, order.FulfilmentStartedAtUTC)
			}
			expectState(t, order, status, "", "", later)
		}
	})
}

func TestIntegrationEventContractAccessors(t *testing.T) {
	now := time.Now().UTC()
	id := uuid.New()

	events := []struct {
		id       uuid.UUID
		occurred time.Time
		name     string
		wantName string
	}{
		{
			userscontracts.UserRegisteredIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			userscontracts.UserRegisteredIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			userscontracts.UserRegisteredIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			userscontracts.EventNameUserRegistered,
		},
		{
			userscontracts.UserProfileUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			userscontracts.UserProfileUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			userscontracts.UserProfileUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			userscontracts.EventNameUserProfileUpdated,
		},
		{
			catcontracts.ProductPublishedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			catcontracts.ProductPublishedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			catcontracts.ProductPublishedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			catcontracts.EventNameProductPublished,
		},
		{
			catcontracts.ProductPriceUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			catcontracts.ProductPriceUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			catcontracts.ProductPriceUpdatedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			catcontracts.EventNameProductPriceUpdated,
		},
		{
			catcontracts.ProductDiscontinuedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			catcontracts.ProductDiscontinuedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			catcontracts.ProductDiscontinuedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			catcontracts.EventNameProductDiscontinued,
		},
		{
			invcontracts.OrderStockReservedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			invcontracts.OrderStockReservedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			invcontracts.OrderStockReservedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			invcontracts.EventNameOrderStockReserved,
		},
		{
			invcontracts.OrderStockRejectedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			invcontracts.OrderStockRejectedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			invcontracts.OrderStockRejectedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			invcontracts.EventNameOrderStockRejected,
		},
		{
			invcontracts.LowStockDetectedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			invcontracts.LowStockDetectedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			invcontracts.LowStockDetectedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			invcontracts.EventNameLowStockDetected,
		},
		{
			ordcontracts.OrderPlacedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			ordcontracts.OrderPlacedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			ordcontracts.OrderPlacedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			ordcontracts.EventNameOrderPlaced,
		},
		{
			ordcontracts.OrderCancelledIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			ordcontracts.OrderCancelledIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			ordcontracts.OrderCancelledIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			ordcontracts.EventNameOrderCancelled,
		},
		{
			shpcontracts.ShipmentDispatchedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			shpcontracts.ShipmentDispatchedIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			shpcontracts.ShipmentDispatchedIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			shpcontracts.EventNameShipmentDispatched,
		},
		{
			shpcontracts.ShipmentDeliveredIntegrationEvent{ID: id, OccurredAtUTC: now}.EventID(),
			shpcontracts.ShipmentDeliveredIntegrationEvent{ID: id, OccurredAtUTC: now}.OccurredOnUTC(),
			shpcontracts.ShipmentDeliveredIntegrationEvent{ID: id, OccurredAtUTC: now}.EventTypeName(),
			shpcontracts.EventNameShipmentDelivered,
		},
	}

	for _, e := range events {
		if e.id != id || !e.occurred.Equal(now) || e.name != e.wantName {
			t.Fatalf("unexpected integration event accessors: %+v", e)
		}
	}
}
