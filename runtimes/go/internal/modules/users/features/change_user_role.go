package features

import (
	"context"
	"net/http"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/database"
	usersdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/users/domain"
)

type ChangeUserRoleCommand struct {
	UserID   uuid.UUID
	RoleName string
}

type ChangeUserRoleHandler struct {
	db    *database.DB
	cache *auth.Cache
}

func NewChangeUserRoleHandler(db *database.DB, cache *auth.Cache) *ChangeUserRoleHandler {
	return &ChangeUserRoleHandler{db: db, cache: cache}
}

func (h *ChangeUserRoleHandler) Handle(ctx context.Context, cmd ChangeUserRoleCommand) (domain.Result[struct{}], error) {
	v := domain.NewValidator()
	v.NotEmptyUUID("UserId", cmd.UserID)
	v.NotEmpty("RoleName", cmd.RoleName).MaxLength("RoleName", cmd.RoleName, 50)
	if verr, failed := v.Err(); failed {
		return domain.FailureUnit(verr), nil
	}

	role, ok := usersdomain.RoleFromName(cmd.RoleName)
	if !ok {
		return domain.FailureUnit(usersdomain.ErrInvalidRole(cmd.RoleName)), nil
	}

	// The user's row stays locked until commit, so a concurrent profile update cannot interleave, and only the
	// roles are written.
	var user *usersdomain.User
	err := h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		var err error
		if user, err = h.db.GetByID(txCtx, cmd.UserID); err != nil || user == nil {
			return err
		}
		user.SetSingleRole(role)
		return h.db.ReplaceRoles(txCtx, user)
	})
	if err != nil {
		return domain.Result[struct{}]{}, err
	}
	if user == nil {
		return domain.FailureUnit(usersdomain.ErrUserNotFound(cmd.UserID)), nil
	}

	h.cache.Remove("auth:permissions:" + user.IdentityID)
	return domain.SuccessUnit(), nil
}

type changeRoleRequest struct {
	RoleName string `json:"roleName"`
}

func ChangeUserRoleEndpoint(h *ChangeUserRoleHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}

		var req changeRoleRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}

		res, err := h.Handle(r.Context(), ChangeUserRoleCommand{
			UserID:   id,
			RoleName: req.RoleName,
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
