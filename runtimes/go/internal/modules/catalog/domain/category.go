package domain

import (
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type Category struct {
	domain.Aggregate
	ID           uuid.UUID
	Slug         string
	Name         string
	Description  string
	CreatedAtUTC time.Time
}

func CreateCategory(slug, name, description string, now time.Time) domain.Result[*Category] {
	if strings.TrimSpace(slug) == "" || strings.TrimSpace(name) == "" {
		return domain.Failure[*Category](domain.NewProblem("Catalog.InvalidCategory", "Category slug and name are required."))
	}
	return domain.Success(&Category{
		ID:           uuid.Must(uuid.NewV7()),
		Slug:         strings.ToLower(strings.TrimSpace(slug)),
		Name:         strings.TrimSpace(name),
		Description:  strings.TrimSpace(description),
		CreatedAtUTC: now.UTC(),
	})
}
