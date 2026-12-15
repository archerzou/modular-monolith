package domain

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type Order struct {
	domain.Aggregate
	ID                 uuid.UUID
	OrderNumber        string
	CustomerID         uuid.UUID
	CustomerName       string
	CustomerEmail      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Currency           string
	TotalAmount        domain.Money
	Status             OrderStatus
	Carrier            *string
	TrackingCode       *string
	RejectionReason    *string
	CancellationReason *string
	IdempotencyKey     *string
	// FulfilmentStartedAtUTC is set when the warehouse starts picking; the order can no longer be cancelled.
	FulfilmentStartedAtUTC *time.Time
	CreatedAtUTC           time.Time
	UpdatedAtUTC           time.Time
	Items                  []OrderItem
}

func CreateOrder(
	customerID uuid.UUID,
	customerName, recipientName, customerEmail string,
	street, city, country, postal, currency string,
	lineSnapshots []OrderLineSnapshot,
	idempotencyKey *string,
	now time.Time,
) domain.Result[*Order] {
	if len(lineSnapshots) == 0 {
		return domain.Failure[*Order](ErrEmptyOrder)
	}

	ts := now.UTC()
	orderID := uuid.Must(uuid.NewV7())
	shortToken := strings.ToUpper(strings.ReplaceAll(orderID.String(), "-", "")[20:])
	orderNumber := fmt.Sprintf("ORD-%s-%s", ts.Format("20060102"), shortToken)

	items := make([]OrderItem, 0, len(lineSnapshots))
	var total domain.Money
	for _, sn := range lineSnapshots {
		unitRounded := domain.RoundMoney(sn.UnitPrice)
		lineTotal := domain.RoundMoney(unitRounded.Mul(sn.Quantity))
		items = append(items, OrderItem{
			ID:          uuid.Must(uuid.NewV7()),
			OrderID:     orderID,
			ProductID:   sn.ProductID,
			SKU:         sn.SKU,
			ProductName: sn.ProductName,
			Quantity:    sn.Quantity,
			UnitPrice:   unitRounded,
			LineTotal:   lineTotal,
		})
		total = total.Add(lineTotal)
	}

	cleanCustomerName := strings.TrimSpace(customerName)
	shippingRecipient := strings.TrimSpace(recipientName)
	if shippingRecipient == "" {
		shippingRecipient = cleanCustomerName
	}

	order := &Order{
		ID:                 orderID,
		OrderNumber:        orderNumber,
		CustomerID:         customerID,
		CustomerName:       cleanCustomerName,
		CustomerEmail:      strings.ToLower(strings.TrimSpace(customerEmail)),
		ShippingStreet:     strings.TrimSpace(street),
		ShippingCity:       strings.TrimSpace(city),
		ShippingCountry:    strings.TrimSpace(country),
		ShippingPostalCode: strings.TrimSpace(postal),
		Currency:           strings.ToUpper(strings.TrimSpace(currency)),
		TotalAmount:        domain.RoundMoney(total),
		Status:             OrderStatusPendingStock,
		IdempotencyKey:     idempotencyKey,
		CreatedAtUTC:       ts,
		UpdatedAtUTC:       ts,
		Items:              items,
	}

	order.Raise(OrderPlacedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeOrderPlaced,
		},
		OrderID:            order.ID,
		OrderNumber:        order.OrderNumber,
		CustomerID:         order.CustomerID,
		CustomerName:       cleanCustomerName,
		RecipientName:      shippingRecipient,
		CustomerEmail:      order.CustomerEmail,
		ShippingStreet:     order.ShippingStreet,
		ShippingCity:       order.ShippingCity,
		ShippingCountry:    order.ShippingCountry,
		ShippingPostalCode: order.ShippingPostalCode,
		Items:              lineSnapshots,
	})
	return domain.Success(order)
}

func (o *Order) ConfirmStock(now time.Time) {
	if o.Status != OrderStatusPendingStock {
		return
	}
	o.Status = OrderStatusConfirmed
	o.UpdatedAtUTC = now.UTC()
}

func (o *Order) RejectNoStock(reason string, now time.Time) {
	if o.Status != OrderStatusPendingStock {
		return
	}
	rc := reason
	o.Status = OrderStatusStockRejected
	o.RejectionReason = &rc
	o.UpdatedAtUTC = now.UTC()
}

func (o *Order) Cancel(reason string, now time.Time) domain.Result[struct{}] {
	if o.Status != OrderStatusPendingStock && o.Status != OrderStatusConfirmed {
		return domain.FailureUnit(ErrCannotCancelInStatus(o.Status))
	}
	if o.FulfilmentStartedAtUTC != nil {
		return domain.FailureUnit(ErrFulfilmentStarted)
	}
	cleanReason := strings.TrimSpace(reason)
	if cleanReason == "" {
		cleanReason = "Customer requested cancellation"
	}
	ts := now.UTC()
	o.Status = OrderStatusCancelled
	o.CancellationReason = &cleanReason
	o.UpdatedAtUTC = ts

	o.Raise(OrderCancelledDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeOrderCancelled,
		},
		OrderID:     o.ID,
		OrderNumber: o.OrderNumber,
		Reason:      cleanReason,
	})
	return domain.SuccessUnit()
}

// MarkFulfilmentStarted records that the warehouse started picking the order.
func (o *Order) MarkFulfilmentStarted(now time.Time) {
	// A shipment exists only after stock was reserved, so picking can start before Orders handles the reservation.
	if (o.Status != OrderStatusPendingStock && o.Status != OrderStatusConfirmed) || o.FulfilmentStartedAtUTC != nil {
		return
	}
	ts := now.UTC()
	o.FulfilmentStartedAtUTC = &ts
	o.UpdatedAtUTC = ts
}

func (o *Order) MarkShipped(carrier, trackingCode string, now time.Time) {
	if o.Status == OrderStatusCancelled || o.Status == OrderStatusStockRejected {
		return
	}
	if o.Status == OrderStatusDelivered {
		// The dispatched event can arrive after the delivered one: keep Delivered, but record the carrier once.
		if o.Carrier != nil {
			return
		}
	} else {
		o.Status = OrderStatusShipped
	}
	c := carrier
	t := trackingCode
	o.Carrier = &c
	o.TrackingCode = &t
	o.UpdatedAtUTC = now.UTC()
}

func (o *Order) MarkDelivered(now time.Time) {
	// The delivered event can arrive before the stock-reserved one, so PendingStock is accepted too.
	if o.Status != OrderStatusPendingStock && o.Status != OrderStatusConfirmed && o.Status != OrderStatusShipped {
		return
	}
	o.Status = OrderStatusDelivered
	o.UpdatedAtUTC = now.UTC()
}
