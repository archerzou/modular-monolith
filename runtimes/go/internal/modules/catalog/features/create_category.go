package features

import (
	"context"
	"net/http"
	"strings"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/database"
	catdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/catalog/domain"
)

type CreateCategoryCommand struct {
	Slug        string
	Name        string
	Description string
}

type CreateCategoryHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewCreateCategoryHandler(db *database.DB, clock common.Clock) *CreateCategoryHandler {
	return &CreateCategoryHandler{db: db, clock: clock}
}

func (h *CreateCategoryHandler) Handle(ctx context.Context, cmd CreateCategoryCommand) (domain.Result[uuid.UUID], error) {
	v := domain.NewValidator()
	v.NotEmpty("Slug", cmd.Slug).MaxLength("Slug", cmd.Slug, 80).Format("Slug", slugAndSKURegex.MatchString(cmd.Slug))
	v.NotEmpty("Name", cmd.Name).MaxLength("Name", cmd.Name, 120)
	v.MaxLength("Description", cmd.Description, 500)
	if verr, failed := v.Err(); failed {
		return domain.Failure[uuid.UUID](verr), nil
	}

	normSlug := strings.ToLower(strings.TrimSpace(cmd.Slug))
	exists, err := h.db.CategoryExistsBySlug(ctx, normSlug)
	if err != nil {
		return domain.Result[uuid.UUID]{}, err
	}
	if exists {
		return domain.Failure[uuid.UUID](catdomain.ErrCategorySlugExists), nil
	}

	res := catdomain.CreateCategory(normSlug, cmd.Name, cmd.Description, h.clock.NowUTC())
	if res.IsFailure() {
		return domain.Failure[uuid.UUID](res.Error()), nil
	}
	if err := h.db.InsertCategory(ctx, res.Value()); err != nil {
		// A concurrent create of the same slug passed the check above and committed first.
		if database.IsDuplicateCategorySlug(err) {
			return domain.Failure[uuid.UUID](catdomain.ErrCategorySlugExists), nil
		}
		return domain.Result[uuid.UUID]{}, err
	}
	return domain.Success(res.Value().ID), nil
}

type createCategoryRequest struct {
	Slug        string  `json:"slug"`
	Name        string  `json:"name"`
	Description *string `json:"description"`
}

func CreateCategoryEndpoint(h *CreateCategoryHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		var req createCategoryRequest
		if verr, ok := web.DecodeJSON(r, &req); !ok {
			web.WriteProblem(w, verr)
			return
		}
		desc := ""
		if req.Description != nil {
			desc = *req.Description
		}

		res, err := h.Handle(r.Context(), CreateCategoryCommand{
			Slug:        req.Slug,
			Name:        req.Name,
			Description: desc,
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
		w.Header().Set("Location", "/api/catalog/categories/"+idStr)
		web.WriteJSON(w, http.StatusCreated, map[string]string{"categoryId": idStr})
	}
}
