package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
)

type OpenPurchaseOrderCommand struct {
	ProductID uuid.UUID
	Supplier  string
	Quantity  int
}

type OpenPurchaseOrderHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewOpenPurchaseOrderHandler(db *database.DB, clock common.Clock) *OpenPurchaseOrderHandler {
	return &OpenPurchaseOrderHandler{db: db, clock: clock}
}

func (h *OpenPurchaseOrderHandler) Handle(ctx context.Context, cmd OpenPurchaseOrderCommand) (domain.Result[uuid.UUID], error) {
	result := invdomain.NewPurchaseOrder(cmd.ProductID, cmd.Supplier, cmd.Quantity, h.clock.NowUTC())
	if result.IsFailure() {
		return domain.Failure[uuid.UUID](result.Error()), nil
	}
	order := result.Value()
	out := domain.Success(order.ID)
	err := h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		items, err := h.db.GetStockItemsForUpdate(txCtx, []uuid.UUID{cmd.ProductID})
		if err != nil {
			return err
		}
		item := items[cmd.ProductID]
		if item == nil {
			out = domain.Failure[uuid.UUID](invdomain.ErrStockItemNotFound(cmd.ProductID))
			return nil
		}
		if item.IsDiscontinued {
			out = domain.Failure[uuid.UUID](invdomain.ErrPurchaseOrderDiscontinued)
			return nil
		}
		return h.db.InsertPurchaseOrder(txCtx, order)
	})
	return out, err
}

func OpenPurchaseOrderEndpoint(h *OpenPurchaseOrderHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {

		var req struct {
			ProductID uuid.UUID `json:"productId"`
			Supplier  string    `json:"supplier"`
			Quantity  int       `json:"quantity"`
		}
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		result, err := h.Handle(r.Context(), OpenPurchaseOrderCommand{ProductID: req.ProductID, Supplier: req.Supplier, Quantity: req.Quantity})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if result.IsFailure() {
			web.WriteProblem(w, result.Error())
			return
		}
		web.WriteJSON(w, http.StatusCreated, map[string]uuid.UUID{"purchaseOrderId": result.Value()})
	}
}
