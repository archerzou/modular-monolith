package domain

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type Shipment struct {
	domain.Aggregate
	ID                 uuid.UUID
	ShipmentNumber     string
	OrderID            uuid.UUID
	OrderNumber        string
	CustomerID         *uuid.UUID
	RecipientName      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Status             ShipmentStatus
	Carrier            *string
	TrackingCode       *string
	CreatedAtUTC       time.Time
	UpdatedAtUTC       time.Time
	DispatchedAtUTC    *time.Time
	DeliveredAtUTC     *time.Time
	Items              []ShipmentItem
}

func CreateShipment(
	orderID uuid.UUID,
	orderNumber, recipientName, street, city, country, postal string,
	inputs []ShipmentItemInput,
	now time.Time,
) *Shipment {
	id := uuid.Must(uuid.NewV7())
	ts := now.UTC()
	shortToken := strings.ToUpper(strings.ReplaceAll(id.String(), "-", "")[20:])
	shipmentNumber := fmt.Sprintf("SHP-%s-%s", ts.Format("20060102"), shortToken)

	items := make([]ShipmentItem, 0, len(inputs))
	for _, in := range inputs {
		items = append(items, ShipmentItem{
			ID:          uuid.Must(uuid.NewV7()),
			ShipmentID:  id,
			ProductID:   in.ProductID,
			SKU:         in.SKU,
			ProductName: in.ProductName,
			Quantity:    in.Quantity,
		})
	}

	return &Shipment{
		ID:                 id,
		ShipmentNumber:     shipmentNumber,
		OrderID:            orderID,
		OrderNumber:        orderNumber,
		RecipientName:      recipientName,
		ShippingStreet:     street,
		ShippingCity:       city,
		ShippingCountry:    country,
		ShippingPostalCode: postal,
		Status:             ShipmentStatusPending,
		CreatedAtUTC:       ts,
		UpdatedAtUTC:       ts,
		Items:              items,
	}
}

func (s *Shipment) StartPicking(now time.Time) domain.Result[struct{}] {
	if s.Status != ShipmentStatusPending {
		return domain.FailureUnit(ErrInvalidShipmentTransition(s.Status, "start-picking"))
	}
	s.startFulfilment(now)
	s.Status = ShipmentStatusPicking
	s.UpdatedAtUTC = now.UTC()
	return domain.SuccessUnit()
}

func (s *Shipment) MarkPacked(now time.Time) domain.Result[struct{}] {
	if s.Status != ShipmentStatusPending && s.Status != ShipmentStatusPicking {
		return domain.FailureUnit(ErrInvalidShipmentTransition(s.Status, "mark-packed"))
	}
	s.startFulfilment(now)
	s.Status = ShipmentStatusPacked
	s.UpdatedAtUTC = now.UTC()
	return domain.SuccessUnit()
}

// startFulfilment tells Orders, once, that the warehouse has started on this shipment.
func (s *Shipment) startFulfilment(now time.Time) {
	if s.Status != ShipmentStatusPending {
		return
	}
	s.Raise(ShipmentFulfilmentStartedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: now.UTC(),
			Type:          EventTypeShipmentFulfilmentStarted,
		},
		ShipmentID:     s.ID,
		ShipmentNumber: s.ShipmentNumber,
		OrderID:        s.OrderID,
	})
}

func (s *Shipment) Dispatch(carrier string, trackingCode *string, now time.Time) domain.Result[struct{}] {
	if s.Status != ShipmentStatusPending && s.Status != ShipmentStatusPicking && s.Status != ShipmentStatusPacked {
		return domain.FailureUnit(ErrInvalidShipmentTransition(s.Status, "dispatch"))
	}

	cleanCarrier := strings.TrimSpace(carrier)
	if cleanCarrier == "" {
		cleanCarrier = "DHL Express"
	}

	resolvedTracking := ""
	if trackingCode != nil && strings.TrimSpace(*trackingCode) != "" {
		resolvedTracking = strings.ToUpper(strings.TrimSpace(*trackingCode))
	} else {
		token := strings.ToUpper(strings.ReplaceAll(s.ID.String(), "-", "")[20:])
		resolvedTracking = "TRK-" + token
	}

	ts := now.UTC()
	s.startFulfilment(ts)
	s.Status = ShipmentStatusDispatched
	s.Carrier = &cleanCarrier
	s.TrackingCode = &resolvedTracking
	s.DispatchedAtUTC = &ts
	s.UpdatedAtUTC = ts

	s.Raise(ShipmentDispatchedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeShipmentDispatched,
		},
		ShipmentID:     s.ID,
		ShipmentNumber: s.ShipmentNumber,
		OrderID:        s.OrderID,
		Carrier:        cleanCarrier,
		TrackingCode:   resolvedTracking,
	})
	return domain.SuccessUnit()
}

func (s *Shipment) ConfirmDelivery(now time.Time) domain.Result[struct{}] {
	if s.Status != ShipmentStatusDispatched {
		return domain.FailureUnit(ErrInvalidShipmentTransition(s.Status, "confirm-delivery"))
	}
	ts := now.UTC()
	s.Status = ShipmentStatusDelivered
	s.DeliveredAtUTC = &ts
	s.UpdatedAtUTC = ts

	s.Raise(ShipmentDeliveredDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeShipmentDelivered,
		},
		ShipmentID:     s.ID,
		ShipmentNumber: s.ShipmentNumber,
		OrderID:        s.OrderID,
		DeliveredAtUTC: ts,
	})
	return domain.SuccessUnit()
}

func (s *Shipment) CancelBeforeDispatch(now time.Time) domain.Result[struct{}] {
	if s.Status == ShipmentStatusCancelled {
		return domain.SuccessUnit()
	}
	if s.Status == ShipmentStatusDispatched || s.Status == ShipmentStatusDelivered {
		return domain.FailureUnit(ErrInvalidShipmentTransition(s.Status, "cancel"))
	}
	s.Status = ShipmentStatusCancelled
	s.UpdatedAtUTC = now.UTC()
	return domain.SuccessUnit()
}
