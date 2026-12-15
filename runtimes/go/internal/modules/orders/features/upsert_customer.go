package features

import (
	"context"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/database"
	orddomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/domain"
	userscontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/contracts"
)

type UpsertCustomerCommand struct {
	UserID              uuid.UUID
	Email               string
	FirstName           string
	LastName            string
	ProfileUpdatedAtUTC time.Time
}

type UpsertCustomerHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewUpsertCustomerHandler(db *database.DB, clock common.Clock) *UpsertCustomerHandler {
	return &UpsertCustomerHandler{db: db, clock: clock}
}

func (h *UpsertCustomerHandler) Handle(ctx context.Context, cmd UpsertCustomerCommand) error {
	customer := orddomain.CreateCustomer(cmd.UserID, cmd.Email, cmd.FirstName, cmd.LastName, h.clock.NowUTC())
	return h.db.UpsertCustomer(ctx, customer, cmd.ProfileUpdatedAtUTC)
}

type UserRegisteredIntegrationEventHandler struct {
	handler *UpsertCustomerHandler
}

func NewUserRegisteredIntegrationEventHandler(handler *UpsertCustomerHandler) *UserRegisteredIntegrationEventHandler {
	return &UserRegisteredIntegrationEventHandler{handler: handler}
}

func (h *UserRegisteredIntegrationEventHandler) Handle(ctx context.Context, _ pgx.Tx, evt userscontracts.UserRegisteredIntegrationEvent) error {
	return h.handler.Handle(ctx, UpsertCustomerCommand{
		UserID:              evt.UserID,
		Email:               evt.Email,
		FirstName:           evt.FirstName,
		LastName:            evt.LastName,
		ProfileUpdatedAtUTC: evt.OccurredAtUTC,
	})
}
