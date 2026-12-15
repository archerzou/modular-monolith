package domain

import (
	"strings"
	"time"

	"github.com/google/uuid"
)

type Customer struct {
	ID           uuid.UUID
	Email        string
	FirstName    string
	LastName     string
	CreatedAtUTC time.Time
}

func CreateCustomer(id uuid.UUID, email, firstName, lastName string, now time.Time) *Customer {
	return &Customer{
		ID:           id,
		Email:        strings.ToLower(strings.TrimSpace(email)),
		FirstName:    strings.TrimSpace(firstName),
		LastName:     strings.TrimSpace(lastName),
		CreatedAtUTC: now.UTC(),
	}
}

func (c *Customer) FullName() string {
	return strings.TrimSpace(c.FirstName + " " + c.LastName)
}

func (c *Customer) UpdateName(firstName, lastName string) {
	c.FirstName = strings.TrimSpace(firstName)
	c.LastName = strings.TrimSpace(lastName)
}
