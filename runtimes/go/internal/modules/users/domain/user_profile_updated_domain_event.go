package domain

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeUserProfileUpdated = "UserProfileUpdatedDomainEvent"

type UserProfileUpdatedDomainEvent struct {
	domain.BaseDomainEvent
	UserID    uuid.UUID `json:"userId"`
	Email     string    `json:"email"`
	FirstName string    `json:"firstName"`
	LastName  string    `json:"lastName"`
}

func NewUserProfileUpdatedDomainEvent(userID uuid.UUID, email, firstName, lastName string, now time.Time) UserProfileUpdatedDomainEvent {
	return UserProfileUpdatedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: now.UTC(),
			Type:          EventTypeUserProfileUpdated,
		},
		UserID:    userID,
		Email:     email,
		FirstName: firstName,
		LastName:  lastName,
	}
}
