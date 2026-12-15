package domain

import (
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type StockItem struct {
	domain.Aggregate
	ID               uuid.UUID
	ProductID        uuid.UUID
	SKU              string
	ProductName      string
	QuantityOnHand   int
	QuantityReserved int
	ReorderThreshold int
	IsDiscontinued   bool
	UpdatedAtUTC     time.Time
	Xmin             string
}

func (s *StockItem) AvailableQuantity() int {
	return s.QuantityOnHand - s.QuantityReserved
}

func ProvisionStockItem(productID uuid.UUID, sku, productName string, initialQty, reorderThreshold int, now time.Time) (*StockItem, *StockMovement) {
	if initialQty < 0 {
		initialQty = 0
	}
	if reorderThreshold < 0 {
		reorderThreshold = 0
	}
	ts := now.UTC()
	item := &StockItem{
		ID:               uuid.Must(uuid.NewV7()),
		ProductID:        productID,
		SKU:              strings.ToUpper(strings.TrimSpace(sku)),
		ProductName:      strings.TrimSpace(productName),
		QuantityOnHand:   initialQty,
		QuantityReserved: 0,
		ReorderThreshold: reorderThreshold,
		IsDiscontinued:   false,
		UpdatedAtUTC:     ts,
	}
	var mv *StockMovement
	if initialQty > 0 {
		m := newMovement(item.ID, item.ProductID, item.SKU, MovementInitialStock, initialQty, "Opening stock", ts)
		mv = &m
	}
	return item, mv
}

func (s *StockItem) Restock(quantity int, reference string, now time.Time) domain.Result[StockMovement] {
	if s.IsDiscontinued {
		return domain.Failure[StockMovement](ErrDiscontinuedProduct)
	}
	if quantity <= 0 {
		return domain.Failure[StockMovement](ErrInvalidQuantity)
	}
	ts := now.UTC()
	s.QuantityOnHand += quantity
	s.UpdatedAtUTC = ts

	ref := strings.TrimSpace(reference)
	if ref == "" {
		ref = "Manual warehouse restock"
	}
	return domain.Success(newMovement(s.ID, s.ProductID, s.SKU, MovementRestock, quantity, ref, ts))
}

func (s *StockItem) Adjust(quantityDelta int, newReorderThreshold *int, reason string, now time.Time) domain.Result[StockMovement] {
	projected := s.QuantityOnHand + quantityDelta
	if projected < s.QuantityReserved {
		return domain.Failure[StockMovement](ErrNegativeOnHandResult)
	}
	ts := now.UTC()
	s.QuantityOnHand = projected
	if newReorderThreshold != nil {
		rt := *newReorderThreshold
		if rt < 0 {
			rt = 0
		}
		s.ReorderThreshold = rt
	}
	s.UpdatedAtUTC = ts
	s.checkLowStock(ts)

	ref := strings.TrimSpace(reason)
	if ref == "" {
		ref = "Inventory cycle count adjustment"
	}
	return domain.Success(newMovement(s.ID, s.ProductID, s.SKU, MovementAdjustment, quantityDelta, ref, ts))
}

func (s *StockItem) Reserve(quantity int, orderNumber string, now time.Time) domain.Result[StockMovement] {
	if quantity <= 0 {
		return domain.Failure[StockMovement](ErrInvalidQuantity)
	}
	if s.AvailableQuantity() < quantity {
		return domain.Failure[StockMovement](ErrInsufficientStock(s.SKU, quantity, s.AvailableQuantity()))
	}
	ts := now.UTC()
	s.QuantityReserved += quantity
	s.UpdatedAtUTC = ts
	s.checkLowStock(ts)

	return domain.Success(newMovement(
		s.ID,
		s.ProductID,
		s.SKU,
		MovementReserved,
		-quantity,
		fmt.Sprintf("Reserved for order %s", orderNumber),
		ts,
	))
}

func (s *StockItem) ReleaseReservation(quantity int, orderNumber string, now time.Time) StockMovement {
	if quantity < 0 {
		quantity = 0
	}
	released := quantity
	if released > s.QuantityReserved {
		released = s.QuantityReserved
	}
	ts := now.UTC()
	s.QuantityReserved -= released
	s.UpdatedAtUTC = ts

	return newMovement(
		s.ID,
		s.ProductID,
		s.SKU,
		MovementReleased,
		released,
		fmt.Sprintf("Released from cancelled order %s", orderNumber),
		ts,
	)
}

// DispatchReleased takes shipped units off the shelf when their reservation was already released,
// without touching what other orders hold reserved.
func (s *StockItem) DispatchReleased(quantity int, shipmentNumber string, now time.Time) StockMovement {
	dispatched := max(0, min(quantity, s.QuantityOnHand))
	ts := now.UTC()
	s.QuantityOnHand -= dispatched
	s.UpdatedAtUTC = ts
	return newMovement(
		s.ID,
		s.ProductID,
		s.SKU,
		MovementDispatched,
		-dispatched,
		"Dispatched in shipment "+shipmentNumber+" after its order was cancelled",
		ts,
	)
}

func (s *StockItem) CommitDispatch(quantity int, shipmentNumber string, now time.Time) StockMovement {
	if quantity < 0 {
		quantity = 0
	}
	committed := quantity
	if committed > s.QuantityReserved {
		committed = s.QuantityReserved
	}
	ts := now.UTC()
	s.QuantityReserved -= committed
	if s.QuantityOnHand >= committed {
		s.QuantityOnHand -= committed
	} else {
		s.QuantityOnHand = 0
	}
	s.UpdatedAtUTC = ts

	return newMovement(
		s.ID,
		s.ProductID,
		s.SKU,
		MovementDispatched,
		-committed,
		fmt.Sprintf("Dispatched in shipment %s", shipmentNumber),
		ts,
	)
}

func (s *StockItem) MarkDiscontinued(now time.Time) {
	s.IsDiscontinued = true
	s.UpdatedAtUTC = now.UTC()
}

func (s *StockItem) checkLowStock(now time.Time) {
	if s.AvailableQuantity() <= s.ReorderThreshold && !s.IsDiscontinued {
		s.Raise(LowStockDetectedDomainEvent{
			BaseDomainEvent: domain.BaseDomainEvent{
				ID:            uuid.Must(uuid.NewV7()),
				OccurredAtUTC: now.UTC(),
				Type:          EventTypeLowStockDetected,
			},
			ProductID:         s.ProductID,
			SKU:               s.SKU,
			ProductName:       s.ProductName,
			AvailableQuantity: s.AvailableQuantity(),
			ReorderThreshold:  s.ReorderThreshold,
		})
	}
}
