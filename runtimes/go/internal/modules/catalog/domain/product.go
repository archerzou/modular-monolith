package domain

import (
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

type Product struct {
	domain.Aggregate
	ID           uuid.UUID
	CategoryID   uuid.UUID
	SKU          string
	Name         string
	Description  string
	UnitPrice    domain.Money
	Currency     string
	WeightGrams  int
	Status       ProductStatus
	CreatedAtUTC time.Time
	UpdatedAtUTC time.Time
}

func CreateDraftProduct(
	categoryID uuid.UUID,
	sku, name, description string,
	unitPrice domain.Money,
	currency string,
	weightGrams int,
	now time.Time,
) domain.Result[*Product] {
	rounded := domain.RoundMoney(unitPrice)
	if !rounded.IsPositive() {
		return domain.Failure[*Product](ErrNonPositivePrice)
	}
	cur := strings.ToUpper(strings.TrimSpace(currency))
	if cur == "" {
		cur = "USD"
	}
	if weightGrams < 1 {
		weightGrams = 1
	}
	ts := now.UTC()
	return domain.Success(&Product{
		ID:           uuid.Must(uuid.NewV7()),
		CategoryID:   categoryID,
		SKU:          strings.ToUpper(strings.TrimSpace(sku)),
		Name:         strings.TrimSpace(name),
		Description:  strings.TrimSpace(description),
		UnitPrice:    rounded,
		Currency:     cur,
		WeightGrams:  weightGrams,
		Status:       ProductStatusDraft,
		CreatedAtUTC: ts,
		UpdatedAtUTC: ts,
	})
}

func (p *Product) Publish(now time.Time) domain.Result[struct{}] {
	if p.Status == ProductStatusDiscontinued {
		return domain.FailureUnit(ErrCannotPublishDiscontinued)
	}
	if p.Status == ProductStatusActive {
		return domain.FailureUnit(ErrProductAlreadyPublished)
	}
	if !p.UnitPrice.IsPositive() {
		return domain.FailureUnit(ErrNonPositivePrice)
	}
	ts := now.UTC()
	p.Status = ProductStatusActive
	p.UpdatedAtUTC = ts
	p.Raise(ProductPublishedDomainEvent{
		BaseDomainEvent: domain.BaseDomainEvent{
			ID:            uuid.Must(uuid.NewV7()),
			OccurredAtUTC: ts,
			Type:          EventTypeProductPublished,
		},
		ProductID: p.ID,
		SKU:       p.SKU,
		Name:      p.Name,
		UnitPrice: p.UnitPrice,
		Currency:  p.Currency,
	})
	return domain.SuccessUnit()
}

func (p *Product) UpdateDetails(name, description string, weightGrams int, now time.Time) domain.Result[struct{}] {
	if p.Status == ProductStatusDiscontinued {
		return domain.FailureUnit(ErrCannotModifyDiscontinued)
	}
	if weightGrams < 1 {
		weightGrams = 1
	}
	p.Name = strings.TrimSpace(name)
	p.Description = strings.TrimSpace(description)
	p.WeightGrams = weightGrams
	p.UpdatedAtUTC = now.UTC()
	return domain.SuccessUnit()
}

func (p *Product) UpdatePrice(newUnitPrice domain.Money, now time.Time) domain.Result[struct{}] {
	if p.Status == ProductStatusDiscontinued {
		return domain.FailureUnit(ErrCannotModifyDiscontinued)
	}
	rounded := domain.RoundMoney(newUnitPrice)
	if !rounded.IsPositive() {
		return domain.FailureUnit(ErrNonPositivePrice)
	}
	if p.UnitPrice.Equal(rounded) {
		return domain.SuccessUnit()
	}
	prev := p.UnitPrice
	ts := now.UTC()
	p.UnitPrice = rounded
	p.UpdatedAtUTC = ts

	if p.Status == ProductStatusActive {
		p.Raise(ProductPriceUpdatedDomainEvent{
			BaseDomainEvent: domain.BaseDomainEvent{
				ID:            uuid.Must(uuid.NewV7()),
				OccurredAtUTC: ts,
				Type:          EventTypeProductPriceUpdated,
			},
			ProductID:         p.ID,
			SKU:               p.SKU,
			PreviousUnitPrice: prev,
			NewUnitPrice:      p.UnitPrice,
			Currency:          p.Currency,
		})
	}
	return domain.SuccessUnit()
}

func (p *Product) Discontinue(now time.Time) domain.Result[struct{}] {
	if p.Status == ProductStatusDiscontinued {
		return domain.FailureUnit(ErrProductNotActiveDiscontinue)
	}
	wasActive := p.Status == ProductStatusActive
	ts := now.UTC()
	p.Status = ProductStatusDiscontinued
	p.UpdatedAtUTC = ts

	if wasActive {
		p.Raise(ProductDiscontinuedDomainEvent{
			BaseDomainEvent: domain.BaseDomainEvent{
				ID:            uuid.Must(uuid.NewV7()),
				OccurredAtUTC: ts,
				Type:          EventTypeProductDiscontinued,
			},
			ProductID: p.ID,
			SKU:       p.SKU,
		})
	}
	return domain.SuccessUnit()
}
