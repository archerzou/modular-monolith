package domain

import (
	"fmt"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func ErrShipmentNotFound(id uuid.UUID) domain.Error {
	return domain.NewNotFound("Shipments.NotFound", fmt.Sprintf("Shipment '%s' was not found.", id))
}

func ErrInvalidShipmentTransition(current ShipmentStatus, action string) domain.Error {
	return domain.NewConflict(
		"Shipments.InvalidTransition",
		fmt.Sprintf("Cannot perform '%s' when shipment is in status '%s'.", action, current),
	)
}

func ErrShipmentChangedConcurrently(id uuid.UUID) domain.Error {
	return domain.NewConflict(
		"Shipments.ChangedConcurrently",
		fmt.Sprintf("Shipment '%s' was changed by another request. Reload it and try again.", id),
	)
}
