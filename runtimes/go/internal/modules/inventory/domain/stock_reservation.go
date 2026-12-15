package domain

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type StockReservation struct {
	domain.Aggregate
	ID                 uuid.UUID
	OrderID            uuid.UUID
	OrderNumber        string
	RecipientName      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Status             ReservationStatus
	RejectionReason    *string
	CreatedAtUTC       time.Time
	UpdatedAtUTC       time.Time
	Lines              []StockReservationLine
}

func CreateReservedReservation(
	orderID uuid.UUID,
	orderNumber, recipientName, street, city, country, postal string,
	snapshots []ReservedLineSnapshot,
	now time.Time,
	customerID *uuid.UUID,
) *StockReservation {
	id := uuid.Must(uuid.NewV7())
	ts := now.UTC()
	lines := make([]StockReservationLine, 0, len(snapshots))
	for _, sn := range snapshots {
		lines = append(lines, StockReservationLine{
			ID:                 uuid.Must(uuid.NewV7()),
			StockReservationID: id,
			ProductID:          sn.ProductID,
			SKU:                sn.SKU,
			ProductName:        sn.ProductName,
			Quantity:           sn.Quantity,
		})
	}
	res := &StockReservation{
		ID:                 id,
		OrderID:            orderID,
		OrderNumber:        orderNumber,
		RecipientName:      recipientName,
		ShippingStreet:     street,
		ShippingCity:       city,
		ShippingCountry:    country,
		ShippingPostalCode: postal,
		Status:             ReservationStatusReserved,
		CreatedAtUTC:       ts,
		UpdatedAtUTC:       ts,
		Lines:              lines,
	}
	res.Raise(OrderStockReservedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeOrderStockReserved,
		},
		OrderID:            orderID,
		OrderNumber:        orderNumber,
		RecipientName:      recipientName,
		ShippingStreet:     street,
		ShippingCity:       city,
		ShippingCountry:    country,
		ShippingPostalCode: postal,
		ReservedItems:      snapshots,
		CustomerID:         customerID,
	})
	return res
}

func CreateRejectedReservation(
	orderID uuid.UUID,
	orderNumber, recipientName, street, city, country, postal, reason string,
	now time.Time,
) *StockReservation {
	ts := now.UTC()
	rcopy := reason
	res := &StockReservation{
		ID:                 uuid.Must(uuid.NewV7()),
		OrderID:            orderID,
		OrderNumber:        orderNumber,
		RecipientName:      recipientName,
		ShippingStreet:     street,
		ShippingCity:       city,
		ShippingCountry:    country,
		ShippingPostalCode: postal,
		Status:             ReservationStatusRejected,
		RejectionReason:    &rcopy,
		CreatedAtUTC:       ts,
		UpdatedAtUTC:       ts,
	}
	res.Raise(OrderStockRejectedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeOrderStockRejected,
		},
		OrderID:     orderID,
		OrderNumber: orderNumber,
		Reason:      reason,
	})
	return res
}

func (r *StockReservation) MarkReleased(now time.Time) bool {
	if r.Status != ReservationStatusReserved {
		return false
	}
	r.Status = ReservationStatusReleased
	r.UpdatedAtUTC = now.UTC()
	return true
}

// MarkCommitted records the dispatch. A released reservation can still be committed: the order was
// cancelled after the warehouse had already shipped it.
func (r *StockReservation) MarkCommitted(now time.Time) bool {
	if r.Status != ReservationStatusReserved && r.Status != ReservationStatusReleased {
		return false
	}
	r.Status = ReservationStatusCommitted
	r.UpdatedAtUTC = now.UTC()
	return true
}
