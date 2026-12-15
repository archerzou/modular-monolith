package features

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
)

type GetOrderByIDQuery struct {
	OrderID    uuid.UUID
	CustomerID *uuid.UUID
}

type OrderItemResponse struct {
	ID          string       `json:"id"`
	ProductID   string       `json:"productId"`
	SKU         string       `json:"sku"`
	ProductName string       `json:"productName"`
	Quantity    int          `json:"quantity"`
	UnitPrice   domain.Money `json:"unitPrice"`
	LineTotal   domain.Money `json:"lineTotal"`
}

type OrderResponse struct {
	ID                 string              `json:"id"`
	OrderNumber        string              `json:"orderNumber"`
	CustomerID         string              `json:"customerId"`
	CustomerName       string              `json:"customerName"`
	CustomerEmail      string              `json:"customerEmail"`
	ShippingStreet     string              `json:"shippingStreet"`
	ShippingCity       string              `json:"shippingCity"`
	ShippingCountry    string              `json:"shippingCountry"`
	ShippingPostalCode string              `json:"shippingPostalCode"`
	Currency           string              `json:"currency"`
	TotalAmount        domain.Money        `json:"totalAmount"`
	Status             string              `json:"status"`
	Carrier            *string             `json:"carrier"`
	TrackingCode       *string             `json:"trackingCode"`
	RejectionReason    *string             `json:"rejectionReason"`
	CancellationReason *string             `json:"cancellationReason"`
	CreatedAtUTC       string              `json:"createdAtUtc"`
	UpdatedAtUTC       string              `json:"updatedAtUtc"`
	Items              []OrderItemResponse `json:"items"`
}

type GetOrderByIDHandler struct {
	pool *pgxpool.Pool
}

func NewGetOrderByIDHandler(pool *pgxpool.Pool) *GetOrderByIDHandler {
	return &GetOrderByIDHandler{pool: pool}
}

func (h *GetOrderByIDHandler) Handle(ctx context.Context, query GetOrderByIDQuery) (domain.Result[OrderResponse], error) {
	id := query.OrderID
	const headSQL = `
		SELECT o.id, o.order_number, o.customer_id, o.customer_name, o.customer_email,
		       o.shipping_street, o.shipping_city, o.shipping_country, o.shipping_postal_code,
		       o.currency, o.total_amount, o.status, o.carrier, o.tracking_code,
		       o.rejection_reason, o.cancellation_reason, o.created_at_utc, o.updated_at_utc
		FROM orders.orders o
		WHERE o.id = $1`

	const itemsSQL = `
		SELECT oi.id, oi.product_id, oi.sku, oi.product_name, oi.quantity, oi.unit_price, oi.line_total
		FROM orders.order_items oi
		WHERE oi.order_id = $1
		ORDER BY oi.sku ASC`

	var oid, cid uuid.UUID
	var r OrderResponse
	var createdAt, updatedAt time.Time
	items := make([]OrderItemResponse, 0)

	// The order and its lines go in one batch: one pooled connection and one round trip.
	batch := &pgx.Batch{}
	batch.Queue(headSQL, id).QueryRow(func(row pgx.Row) error {
		return row.Scan(
			&oid, &r.OrderNumber, &cid, &r.CustomerName, &r.CustomerEmail,
			&r.ShippingStreet, &r.ShippingCity, &r.ShippingCountry, &r.ShippingPostalCode,
			&r.Currency, &r.TotalAmount, &r.Status, &r.Carrier, &r.TrackingCode,
			&r.RejectionReason, &r.CancellationReason, &createdAt, &updatedAt,
		)
	})
	batch.Queue(itemsSQL, id).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var iid, pid uuid.UUID
			var it OrderItemResponse
			if err := rows.Scan(&iid, &pid, &it.SKU, &it.ProductName, &it.Quantity, &it.UnitPrice, &it.LineTotal); err != nil {
				return err
			}
			it.ID = iid.String()
			it.ProductID = pid.String()
			it.UnitPrice = domain.RoundMoney(it.UnitPrice)
			it.LineTotal = domain.RoundMoney(it.LineTotal)
			items = append(items, it)
		}
		return nil
	})
	err := h.pool.SendBatch(ctx, batch).Close()
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Failure[OrderResponse](orddomain.ErrOrderNotFound(id)), nil
	}
	if err != nil {
		return domain.Result[OrderResponse]{}, err
	}
	r.ID = oid.String()
	r.CustomerID = cid.String()
	r.TotalAmount = domain.RoundMoney(r.TotalAmount)
	r.CreatedAtUTC = domain.FormatUTC(createdAt)
	r.UpdatedAtUTC = domain.FormatUTC(updatedAt)
	r.Items = items
	if query.CustomerID != nil && r.CustomerID != query.CustomerID.String() {
		return domain.Failure[OrderResponse](orddomain.ErrOrderNotFound(id)), nil
	}
	return domain.Success(r), nil
}

// GetOrderByIDEndpoint handles GET /api/orders/{id}.
func GetOrderByIDEndpoint(h *GetOrderByIDHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		customerID, ok := auth.CustomerScope(w, r, PermOrdersManage)
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), GetOrderByIDQuery{OrderID: id, CustomerID: customerID})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}
		web.WriteJSON(w, http.StatusOK, res.Value())
	}
}
