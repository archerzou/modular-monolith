package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameUserProfileUpdated = "UserProfileUpdatedIntegrationEvent"

type UserProfileUpdatedIntegrationEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	UserID        uuid.UUID `json:"userId"`
	Email         string    `json:"email"`
	FirstName     string    `json:"firstName"`
	LastName      string    `json:"lastName"`
}

func (e UserProfileUpdatedIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e UserProfileUpdatedIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e UserProfileUpdatedIntegrationEvent) EventTypeName() string {
	return EventNameUserProfileUpdated
}
