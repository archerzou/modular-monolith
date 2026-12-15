package features

import (
	"testing"

	"github.com/google/uuid"
)

func TestPlaceOrderAllowsAtMostMaxOrderLines(t *testing.T) {
	cmd := PlaceOrderCommand{
		CustomerID:         uuid.New(),
		ShippingStreet:     "1 Main St",
		ShippingCity:       "Springfield",
		ShippingCountry:    "US",
		ShippingPostalCode: "12345",
	}
	for range MaxOrderLines {
		cmd.Items = append(cmd.Items, PlaceOrderLineRequest{ProductID: uuid.New(), Quantity: 1})
	}
	if verr, failed := validatePlaceOrder(cmd); failed {
		t.Fatalf("%d lines must be accepted: %v", MaxOrderLines, verr)
	}

	cmd.Items = append(cmd.Items, PlaceOrderLineRequest{ProductID: uuid.New(), Quantity: 1})
	verr, failed := validatePlaceOrder(cmd)
	if !failed || len(verr.ValidationErrors) != 1 || verr.ValidationErrors[0].Code != "Items.MaxLength" {
		t.Fatalf("%d lines must be refused with Items.MaxLength, got %+v", MaxOrderLines+1, verr)
	}
}
