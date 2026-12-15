package features

import (
	"context"
	"fmt"
	"net/http"
	"strings"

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

type RegisterUserCommand struct {
	Email     string
	Password  string
	FirstName string
	LastName  string
}

type RegisterUserHandler struct {
	db             *database.DB
	passwordHasher *auth.Argon2idPasswordHasher
	clock          common.Clock
}

func NewRegisterUserHandler(db *database.DB, passwordHasher *auth.Argon2idPasswordHasher, clock common.Clock) *RegisterUserHandler {
	return &RegisterUserHandler{
		db:             db,
		passwordHasher: passwordHasher,
		clock:          clock,
	}
}

// Handle registers a self-service account, which is always a Customer.
func (h *RegisterUserHandler) Handle(ctx context.Context, cmd RegisterUserCommand) (domain.Result[uuid.UUID], error) {
	return h.HandleWithRole(ctx, cmd, usersdomain.RoleCustomer)
}

// HandleWithRole registers an account with a chosen role. Only the demo seeder calls it.
func (h *RegisterUserHandler) HandleWithRole(ctx context.Context, cmd RegisterUserCommand, role usersdomain.Role) (domain.Result[uuid.UUID], error) {
	v := domain.NewValidator()
	v.NotEmpty("Email", cmd.Email).MaxLength("Email", cmd.Email, 256).Format("Email", validateEmailBasic(cmd.Email))
	v.NotEmpty("Password", cmd.Password).MinLength("Password", cmd.Password, 8).MaxLength("Password", cmd.Password, 128)
	v.NotEmpty("FirstName", cmd.FirstName).MaxLength("FirstName", cmd.FirstName, 100)
	v.NotEmpty("LastName", cmd.LastName).MaxLength("LastName", cmd.LastName, 100)
	if verr, failed := v.Err(); failed {
		return domain.Failure[uuid.UUID](verr), nil
	}

	normalizedEmail := strings.ToLower(strings.TrimSpace(cmd.Email))
	exists, err := h.db.ExistsByEmail(ctx, normalizedEmail)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if exists {
		return domain.Failure[uuid.UUID](usersdomain.ErrEmailAlreadyInUse), nil
	}

	hash, err := h.passwordHasher.Hash(cmd.Password)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}

	created := usersdomain.CreateUser(normalizedEmail, cmd.FirstName, cmd.LastName, hash, role, h.clock.NowUTC())
	if created.IsFailure() {
		return domain.Failure[uuid.UUID](created.Error()), nil
	}

	if err := h.db.InsertUser(ctx, created.Value()); err != nil {
		// A concurrent registration of the same email passed the check above and committed first.
		if database.IsDuplicateEmail(err) {
			return domain.Failure[uuid.UUID](usersdomain.ErrEmailAlreadyInUse), nil
		}
		return domain.Result[uuid.UUID]{}, err
	}

	return domain.Success(created.Value().ID), nil
}

type UserRegisteredDomainEventHandler struct {
	getUser  *GetUserHandler
	eventBus eventbus.Bus
}

func NewUserRegisteredDomainEventHandler(getUser *GetUserHandler, eventBus eventbus.Bus) *UserRegisteredDomainEventHandler {
	return &UserRegisteredDomainEventHandler{getUser: getUser, eventBus: eventBus}
}

func (h *UserRegisteredDomainEventHandler) Handle(ctx context.Context, evt usersdomain.UserRegisteredDomainEvent) error {
	userRes, err := h.getUser.Handle(ctx, GetUserQuery{UserID: evt.UserID})
	if err != nil {
		return err
	}
	if userRes.IsFailure() {
		return fmt.Errorf("user not found while dispatching UserRegisteredDomainEvent: %s", userRes.Error().Error())
	}
	u := userRes.Value()
	uid, err := uuid.Parse(u.ID)
	if err != nil {
		return err
	}
	return h.eventBus.Publish(ctx, contracts.UserRegisteredIntegrationEvent{
		ID:            evt.ID,
		OccurredAtUTC: evt.OccurredAtUTC,
		UserID:        uid,
		Email:         u.Email,
		FirstName:     u.FirstName,
		LastName:      u.LastName,
	})
}

type registerRequest struct {
	Email     string `json:"email"`
	Password  string `json:"password"`
	FirstName string `json:"firstName"`
	LastName  string `json:"lastName"`
}

func RegisterUserEndpoint(h *RegisterUserHandler, authMode string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if strings.EqualFold(authMode, "Oidc") {
			web.WriteProblem(w, domain.NewProblem(
				"Users.LocalAuthDisabled",
				"Local password registration is disabled when Authentication:Mode is set to 'Oidc'. Authenticate via your configured Identity Provider.",
			))
			return
		}

		var req registerRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}

		res, err := h.Handle(r.Context(), RegisterUserCommand{
			Email:     req.Email,
			Password:  req.Password,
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

		idStr := res.Value().String()
		w.Header().Set("Location", "/api/users/"+idStr)
		web.WriteJSON(w, http.StatusCreated, map[string]string{"userId": idStr})
	}
}
