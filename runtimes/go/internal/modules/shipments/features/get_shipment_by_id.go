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
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

type GetShipmentByIDQuery struct {
	CustomerID *uuid.UUID
	ShipmentID uuid.UUID
}

type GetShipmentByIDHandler struct {
	pool *pgxpool.Pool
}

func NewGetShipmentByIDHandler(pool *pgxpool.Pool) *GetShipmentByIDHandler {
	return &GetShipmentByIDHandler{pool: pool}
}

func (h *GetShipmentByIDHandler) Handle(ctx context.Context, query GetShipmentByIDQuery) (domain.Result[ShipmentResponse], error) {
	const headSQL = `
		SELECT s.id, s.shipment_number, s.order_id, s.order_number, s.recipient_name,
		       s.shipping_street, s.shipping_city, s.shipping_country, s.shipping_postal_code,
		       s.status, s.carrier, s.tracking_code, s.created_at_utc, s.dispatched_at_utc, s.delivered_at_utc
		FROM shipments.shipments s
		WHERE s.id = $1`
	// A caller who may only see their own shipments gets the ownership check added.
	const ownedHeadSQL = headSQL + ` AND s.customer_id = $2`

	const itemsSQL = `
		SELECT si.id, si.product_id, si.sku, si.product_name, si.quantity
		FROM shipments.shipment_items si
		WHERE si.shipment_id = $1
		ORDER BY si.sku ASC`

	var sid, oid uuid.UUID
	var r ShipmentResponse
	var createdAt time.Time
	var dispatchedAt, deliveredAt *time.Time
	r.Items = make([]ShipmentItemResponse, 0)

	// The shipment and its lines go in one batch: one pooled connection and one round trip.
	batch := &pgx.Batch{}
	headQuery, headArgs := headSQL, []any{query.ShipmentID}
	if query.CustomerID != nil {
		headQuery, headArgs = ownedHeadSQL, append(headArgs, *query.CustomerID)
	}
	batch.Queue(headQuery, headArgs...).QueryRow(func(row pgx.Row) error {
		return row.Scan(
			&sid, &r.ShipmentNumber, &oid, &r.OrderNumber, &r.RecipientName,
			&r.ShippingStreet, &r.ShippingCity, &r.ShippingCountry, &r.ShippingPostalCode,
			&r.Status, &r.Carrier, &r.TrackingCode, &createdAt, &dispatchedAt, &deliveredAt,
		)
	})
	batch.Queue(itemsSQL, query.ShipmentID).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var iid, pid uuid.UUID
			var it ShipmentItemResponse
			if err := rows.Scan(&iid, &pid, &it.SKU, &it.ProductName, &it.Quantity); err != nil {
				return err
			}
			it.ID = iid.String()
			it.ProductID = pid.String()
			r.Items = append(r.Items, it)
		}
		return nil
	})
	err := h.pool.SendBatch(ctx, batch).Close()
	if errors.Is(err, pgx.ErrNoRows) {
		return domain.Failure[ShipmentResponse](shpdomain.ErrShipmentNotFound(query.ShipmentID)), nil
	}
	if err != nil {
		return domain.Result[ShipmentResponse]{}, err
	}
	r.ID = sid.String()
	r.OrderID = oid.String()
	r.CreatedAtUTC = domain.FormatUTC(createdAt)
	r.DispatchedAtUTC = formatOptionalUTC(dispatchedAt)
	r.DeliveredAtUTC = formatOptionalUTC(deliveredAt)
	return domain.Success(r), nil
}

// GetShipmentByIDEndpoint handles GET /api/shipments/{id}.
func GetShipmentByIDEndpoint(h *GetShipmentByIDHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		customerID, ok := auth.CustomerScope(w, r, PermShipmentsManage)
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), GetShipmentByIDQuery{ShipmentID: id, CustomerID: customerID})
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
