package features

import (
	"context"
	"strings"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/database"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
)

type ProvisionExternalUserCommand struct {
	IdentityID string
	Email      string
	FirstName  string
	LastName   string
}

type ProvisionExternalUserHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewProvisionExternalUserHandler(db *database.DB, clock common.Clock) *ProvisionExternalUserHandler {
	return &ProvisionExternalUserHandler{db: db, clock: clock}
}

func (h *ProvisionExternalUserHandler) Handle(ctx context.Context, cmd ProvisionExternalUserCommand) (domain.Result[uuid.UUID], error) {
	if strings.TrimSpace(cmd.IdentityID) == "" || len(strings.TrimSpace(cmd.IdentityID)) > 128 {
		return domain.Failure[uuid.UUID](domain.NewValidation(
			domain.NewValidationFieldError("IdentityId.NotEmpty", "IdentityId is required."),
		)), nil
	}
	if strings.TrimSpace(cmd.Email) == "" || len(strings.TrimSpace(cmd.Email)) > 256 {
		return domain.Failure[uuid.UUID](domain.NewValidation(
			domain.NewValidationFieldError("Email.NotEmpty", "Email is required."),
		)), nil
	}

	byIdentity, err := h.db.GetByIdentityID(ctx, strings.TrimSpace(cmd.IdentityID))
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if byIdentity != nil {
		return domain.Success(byIdentity.ID), nil
	}

	normalizedEmail := strings.ToLower(strings.TrimSpace(cmd.Email))
	byEmail, err := h.db.GetByEmail(ctx, normalizedEmail)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if byEmail != nil {
		return domain.Failure[uuid.UUID](usersdomain.ErrEmailAlreadyInUse), nil
	}

	created := usersdomain.CreateUserFromExternalIdentity(
		cmd.IdentityID,
		normalizedEmail,
		cmd.FirstName,
		cmd.LastName,
		usersdomain.RoleCustomer,
		h.clock.NowUTC(),
	)
	if created.IsFailure() {
		return domain.Failure[uuid.UUID](created.Error()), nil
	}
	if err := h.db.InsertUser(ctx, created.Value()); err != nil {
		switch {
		case database.IsDuplicateIdentityID(err):
			// A concurrent first sign-in of the same identity provisioned the user first.
			winner, getErr := h.db.GetByIdentityID(ctx, created.Value().IdentityID)
			if getErr != nil {
				return domain.Result[uuid.UUID]{}, getErr
			}
			if winner != nil {
				return domain.Success(winner.ID), nil
			}
		case database.IsDuplicateEmail(err):
			return domain.Failure[uuid.UUID](usersdomain.ErrEmailAlreadyInUse), nil
		}
		return domain.Result[uuid.UUID]{}, err
	}
	return domain.Success(created.Value().ID), nil
}
