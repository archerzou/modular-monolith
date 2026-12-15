package contracts

import (
	"time"

	"github.com/google/uuid"
)

const EventNameUserRegistered = "UserRegisteredIntegrationEvent"

type UserRegisteredIntegrationEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	UserID        uuid.UUID `json:"userId"`
	Email         string    `json:"email"`
	FirstName     string    `json:"firstName"`
	LastName      string    `json:"lastName"`
}

func (e UserRegisteredIntegrationEvent) EventID() uuid.UUID       { return e.ID }
func (e UserRegisteredIntegrationEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e UserRegisteredIntegrationEvent) EventTypeName() string    { return EventNameUserRegistered }
