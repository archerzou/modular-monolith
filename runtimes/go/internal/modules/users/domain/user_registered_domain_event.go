package domain

import (
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

const EventTypeUserRegistered = "UserRegisteredDomainEvent"

type UserRegisteredDomainEvent struct {
	domain.BaseDomainEvent
	UserID uuid.UUID `json:"userId"`
}

func NewUserRegisteredDomainEvent(userID uuid.UUID, now time.Time) UserRegisteredDomainEvent {
	return UserRegisteredDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: now.UTC(),
			Type:          EventTypeUserRegistered,
		},
		UserID: userID,
	}
}
