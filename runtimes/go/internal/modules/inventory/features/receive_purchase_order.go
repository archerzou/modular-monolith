package features

import (
	"context"
	"math"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

type ReceivePurchaseOrderCommand struct {
	ID               uuid.UUID
	Quantity         int
	ReceiptReference string
}

type ReceivePurchaseOrderHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewReceivePurchaseOrderHandler(db *database.DB, clock common.Clock) *ReceivePurchaseOrderHandler {
	return &ReceivePurchaseOrderHandler{db: db, clock: clock}
}

func (h *ReceivePurchaseOrderHandler) Handle(ctx context.Context, cmd ReceivePurchaseOrderCommand) (domain.Result[struct{}], error) {
	input := invdomain.NewPurchaseReceipt(cmd.Quantity, cmd.ReceiptReference)
	if input.IsFailure() {
		return domain.FailureUnit(input.Error()), nil
	}
	receipt := input.Value()
	out := domain.SuccessUnit()
	err := h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		order, err := h.db.GetPurchaseOrderForUpdate(txCtx, cmd.ID)
		if err != nil {
			return err
		}
		if order == nil {
			out = domain.FailureUnit(invdomain.ErrPurchaseOrderNotFound)
			return nil
		}

		recorded, err := h.db.GetReceiptQuantity(txCtx, order.ID, receipt.Reference)
		if err != nil {
			return err
		}
		if recorded > 0 {
			if recorded != receipt.Quantity {
				out = domain.FailureUnit(invdomain.ErrReceiptReferenceConflict)
			}
			return nil
		}
		items, err := h.db.GetStockItemsForUpdate(txCtx, []uuid.UUID{order.ProductID})
		if err != nil {
			return err
		}
		item := items[order.ProductID]
		if item == nil {
			out = domain.FailureUnit(invdomain.ErrStockItemNotFound(order.ProductID))
			return nil
		}
		if item.IsDiscontinued {
			out = domain.FailureUnit(invdomain.ErrPurchaseOrderDiscontinued)
			return nil
		}
		if item.QuantityOnHand > math.MaxInt32-receipt.Quantity {
			out = domain.FailureUnit(invdomain.ErrStockCapacityExceeded)
			return nil
		}

		now := h.clock.NowUTC()
		out = order.Receive(receipt, now)
		if out.IsFailure() {
			return nil
		}
		movement := item.Restock(receipt.Quantity, receipt.Reference, now)
		if movement.IsFailure() {
			out = domain.FailureUnit(movement.Error())
			return nil
		}
		mv := movement.Value()
		if err := h.db.SaveStockMutation(txCtx, item, &mv); err != nil {
			return err
		}
		if err := h.db.InsertReceipt(txCtx, order.ID, receipt); err != nil {
			return err
		}
		return h.db.UpdatePurchaseOrder(txCtx, order)
	})
	return out, err
}

func ReceivePurchaseOrderEndpoint(h *ReceivePurchaseOrderHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		var req struct {
			Quantity         int    `json:"quantity"`
			ReceiptReference string `json:"receiptReference"`
		}
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		result, err := h.Handle(r.Context(), ReceivePurchaseOrderCommand{ID: id, Quantity: req.Quantity, ReceiptReference: req.ReceiptReference})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if result.IsFailure() {
			web.WriteProblem(w, result.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}
