package features

import (
	"context"
	"fmt"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	catcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
)

type PlaceOrderLineRequest struct {
	ProductID uuid.UUID
	Quantity  int
}

type PlaceOrderCommand struct {
	CustomerID         uuid.UUID
	FallbackEmail      string
	RecipientName      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Items              []PlaceOrderLineRequest
	IdempotencyKey     string
}

type PlaceOrderHandler struct {
	db      *database.DB
	catalog catcontracts.CatalogPublicAPI
	clock   common.Clock
}

func NewPlaceOrderHandler(db *database.DB, catalog catcontracts.CatalogPublicAPI, clock common.Clock) *PlaceOrderHandler {
	return &PlaceOrderHandler{db: db, catalog: catalog, clock: clock}
}

func (h *PlaceOrderHandler) Handle(ctx context.Context, cmd PlaceOrderCommand) (domain.Result[uuid.UUID], error) {
	if verr, failed := validatePlaceOrder(cmd); failed {
		return domain.Failure[uuid.UUID](verr), nil
	}

	var idempotencyKey *string
	if key := strings.TrimSpace(cmd.IdempotencyKey); key != "" {
		idempotencyKey = &key
	}
	customer, replayed, err := h.db.GetCustomerAndReplayedOrder(ctx, cmd.CustomerID, idempotencyKey)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if replayed != nil {
		return domain.Success(*replayed), nil
	}

	now := h.clock.NowUTC()

	var fallbackCustomer *orddomain.Customer
	if customer == nil {
		if strings.TrimSpace(cmd.FallbackEmail) == "" {
			return domain.Failure[uuid.UUID](orddomain.ErrCustomerNotFound(cmd.CustomerID)), nil
		}
		fbName := strings.TrimSpace(cmd.RecipientName)
		if fbName == "" {
			fbName = strings.Split(cmd.FallbackEmail, "@")[0]
		}
		if runes := []rune(fbName); len(runes) > fallbackCustomerNameMaxLength {
			fbName = strings.TrimSpace(string(runes[:fallbackCustomerNameMaxLength]))
		}
		fallbackCustomer = orddomain.CreateCustomer(cmd.CustomerID, cmd.FallbackEmail, fbName, "", now)
		customer = fallbackCustomer
	}

	// Consolidate duplicate product lines preserving insertion order.
	consolidatedOrder := make([]uuid.UUID, 0, len(cmd.Items))
	qtyByProduct := make(map[uuid.UUID]int, len(cmd.Items))
	for _, item := range cmd.Items {
		if _, seen := qtyByProduct[item.ProductID]; !seen {
			consolidatedOrder = append(consolidatedOrder, item.ProductID)
		}
		qtyByProduct[item.ProductID] += item.Quantity
	}

	products, err := h.catalog.GetActiveProductsByIDs(ctx, consolidatedOrder)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}

	snapshots := make([]orddomain.OrderLineSnapshot, 0, len(consolidatedOrder))
	orderCurrency := ""
	for _, pid := range consolidatedOrder {
		prod, ok := products[pid]
		if !ok {
			return domain.Failure[uuid.UUID](orddomain.ErrProductUnavailable(pid)), nil
		}
		if orderCurrency == "" {
			orderCurrency = prod.Currency
		} else if !strings.EqualFold(orderCurrency, prod.Currency) {
			return domain.Failure[uuid.UUID](orddomain.ErrMixedCurrencies), nil
		}
		snapshots = append(snapshots, orddomain.OrderLineSnapshot{
			ProductID:   prod.ProductID,
			SKU:         prod.SKU,
			ProductName: prod.Name,
			Quantity:    qtyByProduct[pid],
			UnitPrice:   prod.UnitPrice,
		})
	}
	if orderCurrency == "" {
		orderCurrency = "USD"
	}

	created := orddomain.CreateOrder(
		customer.ID,
		customer.FullName(),
		cmd.RecipientName,
		customer.Email,
		cmd.ShippingStreet,
		cmd.ShippingCity,
		cmd.ShippingCountry,
		cmd.ShippingPostalCode,
		orderCurrency,
		snapshots,
		idempotencyKey,
		now,
	)
	if created.IsFailure() {
		return domain.Failure[uuid.UUID](created.Error()), nil
	}

	if err := h.db.InsertOrderWithOptionalCustomer(ctx, fallbackCustomer, created.Value()); err != nil {
		if idempotencyKey == nil || !database.IsIdempotencyKeyConflict(err) {
			return domain.Result[uuid.UUID]{}, err
		}
		// A concurrent retry with the same key placed the order first.
		existing, findErr := h.db.FindOrderByIdempotencyKey(ctx, cmd.CustomerID, *idempotencyKey)
		if findErr != nil || existing == nil {
			return domain.Result[uuid.UUID]{}, err
		}
		return domain.Success(*existing), nil
	}
	return domain.Success(created.Value().ID), nil
}

// MaxOrderLines bounds the lines of one order, so a stock rejection can always describe them.
const MaxOrderLines = 100

// fallbackCustomerNameMaxLength is the width of orders.customers.first_name, which holds the whole fallback name.
const fallbackCustomerNameMaxLength = 100

func validatePlaceOrder(cmd PlaceOrderCommand) (domain.Error, bool) {
	v := domain.NewValidator()
	v.NotEmptyUUID("CustomerId", cmd.CustomerID)
	v.MaxLength("RecipientName", strings.TrimSpace(cmd.RecipientName), 200)
	v.NotEmpty("ShippingStreet", cmd.ShippingStreet).MaxLength("ShippingStreet", cmd.ShippingStreet, 250)
	v.NotEmpty("ShippingCity", cmd.ShippingCity).MaxLength("ShippingCity", cmd.ShippingCity, 100)
	v.NotEmpty("ShippingCountry", cmd.ShippingCountry).MaxLength("ShippingCountry", cmd.ShippingCountry, 100)
	v.NotEmpty("ShippingPostalCode", cmd.ShippingPostalCode).MaxLength("ShippingPostalCode", cmd.ShippingPostalCode, 30)
	v.MaxLength("IdempotencyKey", strings.TrimSpace(cmd.IdempotencyKey), 100)
	v.Rule("Items", domain.RuleNotEmpty, len(cmd.Items) > 0, "At least one order line item is required.").
		Rule("Items", domain.RuleMaxLength, len(cmd.Items) <= MaxOrderLines, fmt.Sprintf("An order can have at most %d lines.", MaxOrderLines))
	for i, item := range cmd.Items {
		prefix := fmt.Sprintf("Items[%d].", i)
		v.NotEmptyUUID(prefix+"ProductId", item.ProductID)
		v.GreaterThan(prefix+"Quantity", float64(item.Quantity), 0).LessThanOrEqual(prefix+"Quantity", float64(item.Quantity), 10_000)
	}
	return v.Err()
}

type orderLineInput struct {
	ProductID uuid.UUID `json:"productId"`
	Quantity  int       `json:"quantity"`
}

type placeOrderRequest struct {
	RecipientName      *string          `json:"recipientName"`
	ShippingStreet     string           `json:"shippingStreet"`
	ShippingCity       string           `json:"shippingCity"`
	ShippingCountry    string           `json:"shippingCountry"`
	ShippingPostalCode string           `json:"shippingPostalCode"`
	Items              []orderLineInput `json:"items"`
}

// PlaceOrderEndpoint handles POST /api/orders.
func PlaceOrderEndpoint(h *PlaceOrderHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		principal, ok := auth.PrincipalFromContext(r.Context())
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		var req placeOrderRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}

		lines := make([]PlaceOrderLineRequest, 0, len(req.Items))
		for _, i := range req.Items {
			lines = append(lines, PlaceOrderLineRequest{
				ProductID: i.ProductID,
				Quantity:  i.Quantity,
			})
		}

		recipient := ""
		if req.RecipientName != nil {
			recipient = *req.RecipientName
		}

		res, err := h.Handle(r.Context(), PlaceOrderCommand{
			CustomerID:         principal.UserID,
			FallbackEmail:      principal.Email,
			RecipientName:      recipient,
			ShippingStreet:     req.ShippingStreet,
			ShippingCity:       req.ShippingCity,
			ShippingCountry:    req.ShippingCountry,
			ShippingPostalCode: req.ShippingPostalCode,
			Items:              lines,
			IdempotencyKey:     r.Header.Get("Idempotency-Key"),
		})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}

		idStr := res.Value().String()
		w.Header().Set("Location", "/api/orders/"+idStr)
		web.WriteJSON(w, http.StatusCreated, map[string]string{"orderId": idStr})
	}
}

// OrderPlacedDomainEventHandler publishes the placed order to other modules.
type OrderPlacedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewOrderPlacedDomainEventHandler(eventBus eventbus.Bus) *OrderPlacedDomainEventHandler {
	return &OrderPlacedDomainEventHandler{eventBus: eventBus}
}

func (h *OrderPlacedDomainEventHandler) Handle(ctx context.Context, evt orddomain.OrderPlacedDomainEvent) error {
	items := make([]contracts.OrderLineItemContract, 0, len(evt.Items))
	for _, i := range evt.Items {
		items = append(items, contracts.OrderLineItemContract{
			ProductID:   i.ProductID,
			SKU:         i.SKU,
			ProductName: i.ProductName,
			Quantity:    i.Quantity,
			UnitPrice:   i.UnitPrice,
		})
	}
	return h.eventBus.Publish(ctx, contracts.OrderPlacedIntegrationEvent{
		ID:                 evt.ID,
		OccurredAtUTC:      evt.OccurredAtUTC,
		OrderID:            evt.OrderID,
		OrderNumber:        evt.OrderNumber,
		CustomerID:         evt.CustomerID,
		RecipientName:      evt.RecipientName,
		CustomerName:       evt.CustomerName,
		CustomerEmail:      evt.CustomerEmail,
		ShippingStreet:     evt.ShippingStreet,
		ShippingCity:       evt.ShippingCity,
		ShippingCountry:    evt.ShippingCountry,
		ShippingPostalCode: evt.ShippingPostalCode,
		Items:              items,
	})
}
