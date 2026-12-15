package domain

import (
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type PurchaseOrderStatus string

const (
	PurchaseOrderOpen      PurchaseOrderStatus = "Open"
	PurchaseOrderPartial   PurchaseOrderStatus = "PartiallyReceived"
	PurchaseOrderReceived  PurchaseOrderStatus = "Received"
	PurchaseOrderCancelled PurchaseOrderStatus = "Cancelled"
)

type PurchaseOrder struct {
	ID               uuid.UUID
	ProductID        uuid.UUID
	Supplier         string
	OrderedQuantity  int
	ReceivedQuantity int
	Status           PurchaseOrderStatus
	CreatedAtUTC     time.Time
	UpdatedAtUTC     time.Time
}

// MaxPurchaseQuantity is the largest quantity one purchase order or receipt may carry.
const MaxPurchaseQuantity = 1_000_000

var (
	ErrPurchaseOrderNotFound     = domain.NewNotFound("Inventory.PurchaseOrderNotFound", "Purchase order was not found.")
	ErrPurchaseOrderDiscontinued = domain.NewConflict("Inventory.ProductDiscontinued", "This product is discontinued.")
	ErrPurchaseOrderClosed       = domain.NewConflict("Inventory.PurchaseOrderClosed", "The purchase order is closed.")
	ErrReceiptReferenceConflict  = domain.NewConflict("Inventory.ReceiptConflict", "This receipt reference was used for a different quantity.")
	ErrStockCapacityExceeded     = domain.NewConflict("Inventory.StockCapacityExceeded", "Receipt would exceed stock capacity.")
	ErrOverReceipt               = domain.NewConflict("Inventory.OverReceipt", "Quantity exceeds the outstanding balance.")
)

func NewPurchaseOrder(productID uuid.UUID, supplier string, quantity int, now time.Time) domain.Result[*PurchaseOrder] {
	supplier = strings.TrimSpace(supplier)
	v := domain.NewValidator()
	v.NotEmptyUUID("ProductId", productID)
	v.NotEmpty("Supplier", supplier).MaxLength("Supplier", supplier, 120)
	v.Between("Quantity", float64(quantity), 1, MaxPurchaseQuantity)
	if verr, failed := v.Err(); failed {
		return domain.Failure[*PurchaseOrder](verr)
	}
	return domain.Success(&PurchaseOrder{ID: uuid.Must(uuid.NewV7()), ProductID: productID, Supplier: supplier, OrderedQuantity: quantity, Status: PurchaseOrderOpen, CreatedAtUTC: now, UpdatedAtUTC: now})
}

type PurchaseReceipt struct {
	Quantity  int
	Reference string
}

func NewPurchaseReceipt(quantity int, reference string) domain.Result[PurchaseReceipt] {
	reference = strings.TrimSpace(reference)
	v := domain.NewValidator()
	v.Between("Quantity", float64(quantity), 1, MaxPurchaseQuantity)
	v.NotEmpty("ReceiptReference", reference).MaxLength("ReceiptReference", reference, 100)
	if verr, failed := v.Err(); failed {
		return domain.Failure[PurchaseReceipt](verr)
	}
	return domain.Success(PurchaseReceipt{Quantity: quantity, Reference: reference})
}

func (p *PurchaseOrder) Receive(receipt PurchaseReceipt, now time.Time) domain.Result[struct{}] {
	if p.Status != PurchaseOrderOpen && p.Status != PurchaseOrderPartial {
		return domain.FailureUnit(ErrPurchaseOrderClosed)
	}
	if receipt.Quantity > p.OrderedQuantity-p.ReceivedQuantity {
		return domain.FailureUnit(ErrOverReceipt)
	}
	p.ReceivedQuantity += receipt.Quantity
	p.Status = PurchaseOrderPartial
	if p.ReceivedQuantity == p.OrderedQuantity {
		p.Status = PurchaseOrderReceived
	}
	p.UpdatedAtUTC = now
	return domain.SuccessUnit()
}

func (p *PurchaseOrder) Cancel(now time.Time) domain.Result[struct{}] {
	if p.Status == PurchaseOrderReceived {
		return domain.FailureUnit(ErrPurchaseOrderClosed)
	}
	if p.Status != PurchaseOrderCancelled {
		p.Status = PurchaseOrderCancelled
		p.UpdatedAtUTC = now
	}
	return domain.SuccessUnit()
}
