package features

import (
	"context"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/eventbus"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/contracts"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/database"
	invdomain "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/inventory/domain"
	ordcontracts "github.com/m-jovanovic/modular-monolith/runtimes/go/internal/modules/orders/contracts"
)

type ReserveOrderStockLine struct {
	ProductID   uuid.UUID
	SKU         string
	ProductName string
	Quantity    int
}

type ReserveOrderStockCommand struct {
	OrderID            uuid.UUID
	OrderNumber        string
	CustomerID         *uuid.UUID
	RecipientName      string
	ShippingStreet     string
	ShippingCity       string
	ShippingCountry    string
	ShippingPostalCode string
	Lines              []ReserveOrderStockLine
}

type ReserveOrderStockHandler struct {
	db    *database.DB
	clock common.Clock
}

func NewReserveOrderStockHandler(db *database.DB, clock common.Clock) *ReserveOrderStockHandler {
	return &ReserveOrderStockHandler{db: db, clock: clock}
}

func (h *ReserveOrderStockHandler) Handle(ctx context.Context, cmd ReserveOrderStockCommand) error {
	return h.db.ExecuteInTx(ctx, func(txCtx context.Context) error {
		existing, err := h.db.GetReservation(txCtx, cmd.OrderID)
		if err != nil {
			return err
		}
		if existing != nil {
			return nil
		}

		now := h.clock.NowUTC()
		rawIDs := make([]uuid.UUID, 0, len(cmd.Lines))
		for _, l := range cmd.Lines {
			rawIDs = append(rawIDs, l.ProductID)
		}
		locked, err := h.db.GetStockItemsForUpdate(txCtx, rawIDs)
		if err != nil {
			return err
		}

		var shortages []string
		for _, line := range cmd.Lines {
			stockItem, ok := locked[line.ProductID]
			if !ok || stockItem == nil {
				shortages = append(shortages, fmt.Sprintf("SKU '%s' has not been provisioned in warehouse inventory.", line.SKU))
				continue
			}
			if stockItem.AvailableQuantity() < line.Quantity {
				shortages = append(shortages, fmt.Sprintf("SKU '%s' requested %d but only %d available.", line.SKU, line.Quantity, stockItem.AvailableQuantity()))
			}
		}

		if len(shortages) > 0 {
			rejected := invdomain.CreateRejectedReservation(
				cmd.OrderID,
				cmd.OrderNumber,
				cmd.RecipientName,
				cmd.ShippingStreet,
				cmd.ShippingCity,
				cmd.ShippingCountry,
				cmd.ShippingPostalCode,
				describeShortages(shortages),
				now,
			)
			return h.db.SaveReservationBatch(txCtx, nil, nil, rejected, true)
		}

		mutated := make([]*invdomain.StockItem, 0, len(cmd.Lines))
		movements := make([]invdomain.StockMovement, 0, len(cmd.Lines))
		snapshots := make([]invdomain.ReservedLineSnapshot, 0, len(cmd.Lines))

		for _, line := range cmd.Lines {
			stockItem := locked[line.ProductID]
			mvRes := stockItem.Reserve(line.Quantity, cmd.OrderNumber, now)
			if mvRes.IsFailure() {
				return fmt.Errorf("reserve invariant error: %s", mvRes.Error().Error())
			}
			mutated = append(mutated, stockItem)
			movements = append(movements, mvRes.Value())
			snapshots = append(snapshots, invdomain.ReservedLineSnapshot{
				ProductID:   line.ProductID,
				SKU:         stockItem.SKU,
				ProductName: stockItem.ProductName,
				Quantity:    line.Quantity,
			})
		}

		reservation := invdomain.CreateReservedReservation(
			cmd.OrderID,
			cmd.OrderNumber,
			cmd.RecipientName,
			cmd.ShippingStreet,
			cmd.ShippingCity,
			cmd.ShippingCountry,
			cmd.ShippingPostalCode,
			snapshots,
			now,
			cmd.CustomerID,
		)
		return h.db.SaveReservationBatch(txCtx, mutated, movements, reservation, true)
	})
}

type OrderStockReservedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewOrderStockReservedDomainEventHandler(eventBus eventbus.Bus) *OrderStockReservedDomainEventHandler {
	return &OrderStockReservedDomainEventHandler{eventBus: eventBus}
}

func (h *OrderStockReservedDomainEventHandler) Handle(ctx context.Context, evt invdomain.OrderStockReservedDomainEvent) error {
	lines := make([]contracts.ReservedOrderLineContract, 0, len(evt.ReservedItems))
	for _, i := range evt.ReservedItems {
		lines = append(lines, contracts.ReservedOrderLineContract{
			ProductID:   i.ProductID,
			SKU:         i.SKU,
			ProductName: i.ProductName,
			Quantity:    i.Quantity,
		})
	}
	return h.eventBus.Publish(ctx, contracts.OrderStockReservedIntegrationEvent{
		ID:                 evt.ID,
		OccurredAtUTC:      evt.OccurredAtUTC,
		OrderID:            evt.OrderID,
		OrderNumber:        evt.OrderNumber,
		CustomerID:         evt.CustomerID,
		RecipientName:      evt.RecipientName,
		ShippingStreet:     evt.ShippingStreet,
		ShippingCity:       evt.ShippingCity,
		ShippingCountry:    evt.ShippingCountry,
		ShippingPostalCode: evt.ShippingPostalCode,
		ReservedItems:      lines,
	})
}

type OrderStockRejectedDomainEventHandler struct {
	eventBus eventbus.Bus
}

func NewOrderStockRejectedDomainEventHandler(eventBus eventbus.Bus) *OrderStockRejectedDomainEventHandler {
	return &OrderStockRejectedDomainEventHandler{eventBus: eventBus}
}

func (h *OrderStockRejectedDomainEventHandler) Handle(ctx context.Context, evt invdomain.OrderStockRejectedDomainEvent) error {
	return h.eventBus.Publish(ctx, contracts.OrderStockRejectedIntegrationEvent{
		ID:            evt.ID,
		OccurredAtUTC: evt.OccurredAtUTC,
		OrderID:       evt.OrderID,
		OrderNumber:   evt.OrderNumber,
		Reason:        evt.Reason,
	})
}

type OrderPlacedIntegrationEventHandler struct {
	handler *ReserveOrderStockHandler
}

func NewOrderPlacedIntegrationEventHandler(handler *ReserveOrderStockHandler) *OrderPlacedIntegrationEventHandler {
	return &OrderPlacedIntegrationEventHandler{handler: handler}
}

func (h *OrderPlacedIntegrationEventHandler) Handle(ctx context.Context, tx pgx.Tx, evt ordcontracts.OrderPlacedIntegrationEvent) error {
	if err := database.LockOrder(ctx, tx, evt.OrderID); err != nil {
		return err
	}
	cancelled, err := database.WasOrderCancelled(ctx, tx, evt.OrderID)
	if err != nil || cancelled {
		return err
	}
	lines := make([]ReserveOrderStockLine, 0, len(evt.Items))
	for _, i := range evt.Items {
		lines = append(lines, ReserveOrderStockLine{
			ProductID:   i.ProductID,
			SKU:         i.SKU,
			ProductName: i.ProductName,
			Quantity:    i.Quantity,
		})
	}
	recipientName := evt.RecipientName
	if recipientName == "" {
		recipientName = evt.CustomerName
	}
	return h.handler.Handle(ctx, ReserveOrderStockCommand{
		OrderID:            evt.OrderID,
		OrderNumber:        evt.OrderNumber,
		CustomerID:         &evt.CustomerID,
		RecipientName:      recipientName,
		ShippingStreet:     evt.ShippingStreet,
		ShippingCity:       evt.ShippingCity,
		ShippingCountry:    evt.ShippingCountry,
		ShippingPostalCode: evt.ShippingPostalCode,
		Lines:              lines,
	})
}

// maxRejectionReasonLength is the width of rejection_reason in inventory.stock_reservations and orders.orders.
const maxRejectionReasonLength = 1000

// describeShortages joins one sentence per short line. When they do not all fit in maxRejectionReasonLength, it
// keeps as many whole sentences as fit and ends with how many lines were left out.
func describeShortages(shortages []string) string {
	reason := strings.Join(shortages, " ")
	if utf8.RuneCountInString(reason) <= maxRejectionReasonLength {
		return reason
	}
	moreLinesShort := func(count int) string {
		if count == 1 {
			return "1 more line cannot be reserved."
		}
		return fmt.Sprintf("%d more lines cannot be reserved.", count)
	}
	var summary strings.Builder
	length, shown := 0, 0
	for ; shown < len(shortages); shown++ {
		next := shortages[shown]
		if summary.Len() > 0 {
			next = " " + next
		}
		omittedIfStoppedHere := " " + moreLinesShort(len(shortages)-shown-1)
		nextLength := utf8.RuneCountInString(next)
		if length+nextLength+utf8.RuneCountInString(omittedIfStoppedHere) > maxRejectionReasonLength {
			break
		}
		summary.WriteString(next)
		length += nextLength
	}
	omitted := moreLinesShort(len(shortages) - shown)
	if summary.Len() == 0 {
		return omitted
	}
	return summary.String() + " " + omitted
}
