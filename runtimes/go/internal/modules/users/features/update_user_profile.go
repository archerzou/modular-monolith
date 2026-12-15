package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/database"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
)

type UpdateUserProfileCommand struct {
	UserID    uuid.UUID
	FirstName string
	LastName  string
}

type UpdateUserProfileHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewUpdateUserProfileHandler(db *database.DB, clock common.Clock) *UpdateUserProfileHandler {
	return &UpdateUserProfileHandler{db: db, clock: clock}
}

func (h *UpdateUserProfileHandler) Handle(ctx context.Context, cmd UpdateUserProfileCommand) (domain.Result[struct{}], error) {
	v := domain.NewValidator()
	v.NotEmptyUUID("UserId", cmd.UserID)
	v.NotEmpty("FirstName", cmd.FirstName).MaxLength("FirstName", cmd.FirstName, 100)
	v.NotEmpty("LastName", cmd.LastName).MaxLength("LastName", cmd.LastName, 100)
	if verr, failed := v.Err(); failed {
		return domain.FailureUnit(verr), nil
	}

	res := domain.SuccessUnit()
	err := h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		user, err := h.db.GetByID(txCtx, cmd.UserID)
		if err != nil {
			return err
		}
		if user == nil {
			res = domain.FailureUnit(usersdomain.ErrUserNotFound(cmd.UserID))
			return nil
		}

		// The clock is read while the user's row is locked, so two updates of one user get event timestamps
		// in commit order and subscribers can keep the newest profile.
		res = user.UpdateProfile(cmd.FirstName, cmd.LastName, h.clock.NowUTC())
		if res.IsFailure() {
			return nil
		}
		return h.db.SaveUser(txCtx, user)
	})
	if err != nil {
		return domain.Result[struct{}]{}, err
	}
	return res, nil
}

type UserProfileUpdatedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewUserProfileUpdatedDomainEventHandler(eventBus eventbus.Bus) *UserProfileUpdatedDomainEventHandler {
	return &UserProfileUpdatedDomainEventHandler{eventBus: eventBus}
}

func (h *UserProfileUpdatedDomainEventHandler) Handle(ctx context.Context, evt usersdomain.UserProfileUpdatedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.UserProfileUpdatedIntegrationEvent{
		ID:            evt.ID,
		OccurredAtUTC: evt.OccurredAtUTC,
		UserID:        evt.UserID,
		Email:         evt.Email,
		FirstName:     evt.FirstName,
		LastName:      evt.LastName,
	})
}

type updateProfileRequest struct {
	FirstName string `json:"firstName"`
	LastName  string `json:"lastName"`
}

func UpdateUserProfileEndpoint(h *UpdateUserProfileHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		principal, ok := auth.PrincipalFromContext(r.Context())
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		var req updateProfileRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}

		res, err := h.Handle(r.Context(), UpdateUserProfileCommand{
			UserID:    principal.UserID,
			FirstName: req.FirstName,
			LastName:  req.LastName,
		})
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
