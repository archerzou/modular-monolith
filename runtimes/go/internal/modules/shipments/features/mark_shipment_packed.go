package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/database"
	shpdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/shipments/domain"
)

type MarkShipmentPackedCommand struct {
	ShipmentID uuid.UUID
}

type MarkShipmentPackedHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewMarkShipmentPackedHandler(db *database.DB, clock common.Clock) *MarkShipmentPackedHandler {
	return &MarkShipmentPackedHandler{db: db, clock: clock}
}

func (h *MarkShipmentPackedHandler) Handle(ctx context.Context, cmd MarkShipmentPackedCommand) (domain.Result[struct{}], error) {
	if cmd.ShipmentID == uuid.Nil {
		return domain.FailureUnit(domain.NewValidation(
			domain.NewValidationFieldError("ShipmentId.NotEmpty", "ShipmentId is required."),
		)), nil
	}
	return h.db.ChangeShipment(ctx, cmd.ShipmentID, func(sh *shpdomain.Shipment) domain.Result[struct{}] {
		return sh.MarkPacked(h.clock.NowUTC())
	})
}

// MarkShipmentPackedEndpoint handles POST /api/shipments/{id}/pack.
func MarkShipmentPackedEndpoint(h *MarkShipmentPackedHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		res, err := h.Handle(r.Context(), MarkShipmentPackedCommand{ShipmentID: id})
		if err != nil {
			web.WriteUnexpectedError(w, err)
			return
		}
		if res.IsFailure() {
			web.WriteProblem(w, res.Error())
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}
}
