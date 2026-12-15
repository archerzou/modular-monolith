package features

import (
	"context"

	"github.com/jackc/pgx/v5"
	userscontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/contracts"
)

// UserProfileUpdatedIntegrationEventHandler runs the same upsert as user-registered: the two events may be
// handled in either order, and the one that occurred last sets the customer's profile.
type UserProfileUpdatedIntegrationEventHandler struct {
	handler *UpsertCustomerHandler
}

func NewUserProfileUpdatedIntegrationEventHandler(handler *UpsertCustomerHandler) *UserProfileUpdatedIntegrationEventHandler {
	return &UserProfileUpdatedIntegrationEventHandler{handler: handler}
}

func (h *UserProfileUpdatedIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt userscontracts.UserProfileUpdatedIntegrationEvent) error {
	return h.handler.Handle(ctx, UpsertCustomerCommand{
		UserID:              evt.UserID,
		Email:               evt.Email,
		FirstName:           evt.FirstName,
		LastName:            evt.LastName,
		ProfileUpdatedAtUTC: evt.OccurredAtUTC,
	})
}
