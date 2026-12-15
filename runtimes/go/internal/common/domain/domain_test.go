package domain_test

import (
	"math"
	"strings"
	"testing"
	"time"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func TestErrorsAndResults(t *testing.T) {
	var zero domain.Error
	if !zero.IsZero() {
		t.Fatal("expected zero Error.IsZero() to be true")
	}

	fail := domain.NewFailure("Srv.Fail", "boom")
	if fail.IsZero() || fail.Type != domain.ErrorTypeFailure || fail.Error() != "Srv.Fail: boom" {
		t.Fatalf("unexpected failure error: %+v", fail)
	}

	fieldErr := domain.NewValidationFieldError("Field.Bad", "bad field")
	valErr := domain.NewValidation(fieldErr)
	if valErr.Type != domain.ErrorTypeValidation || len(valErr.ValidationErrors) != 1 || valErr.Code != "General.Validation" {
		t.Fatalf("unexpected validation error: %+v", valErr)
	}

	prob := domain.NewProblem("Dom.Prob", "problem")
	if prob.Type != domain.ErrorTypeProblem {
		t.Fatalf("expected problem type, got %v", prob.Type)
	}

	nf := domain.NewNotFound("Dom.Missing", "missing")
	if nf.Type != domain.ErrorTypeNotFound {
		t.Fatalf("expected not found type, got %v", nf.Type)
	}

	cf := domain.NewConflict("Dom.Conflict", "conflict")
	if cf.Type != domain.ErrorTypeConflict {
		t.Fatalf("expected conflict type, got %v", cf.Type)
	}

	okRes := domain.Success(42)
	if !okRes.IsSuccess() || okRes.IsFailure() || okRes.Value() != 42 {
		t.Fatalf("unexpected success result: %+v", okRes)
	}

	failRes := domain.Failure[int](nf)
	if failRes.IsSuccess() || !failRes.IsFailure() || failRes.Error().Code != "Dom.Missing" {
		t.Fatalf("unexpected failure result: %+v", failRes)
	}

	okUnit := domain.SuccessUnit()
	if !okUnit.IsSuccess() || okUnit.IsFailure() {
		t.Fatal("expected SuccessUnit to succeed")
	}
	failUnit := domain.FailureUnit(cf)
	if failUnit.IsSuccess() || !failUnit.IsFailure() || failUnit.Error().Code != "Dom.Conflict" {
		t.Fatal("expected FailureUnit to fail")
	}
}

func TestBaseDomainEventAggregateAndFormatting(t *testing.T) {
	evt := domain.NewBaseDomainEvent("SampleDomainEvent")
	if evt.EventID().String() == "" || evt.OccurredOnUTC().IsZero() || evt.EventType() != "SampleDomainEvent" {
		t.Fatalf("unexpected BaseDomainEvent: %+v", evt)
	}

	var agg domain.Aggregate
	agg.Raise(evt)
	evts := agg.DomainEvents()
	if len(evts) != 1 || evts[0].EventID() != evt.EventID() {
		t.Fatalf("unexpected DomainEvents: %+v", evts)
	}
	agg.ClearDomainEvents()
	if len(agg.DomainEvents()) != 0 {
		t.Fatal("expected DomainEvents to be empty after ClearDomainEvents")
	}

	for input, want := range map[string]string{"12.345": "12.34", "12.355": "12.36", "0.125": "0.12", "10": "10.00", "-1.005": "-1.00"} {
		if got := domain.RoundMoney(domain.MustMoney(input)).String(); got != want {
			t.Fatalf("RoundMoney(%s) = %s, want %s (half to even)", input, got, want)
		}
	}

	ts := time.Date(2026, 12, 3, 15, 4, 5, 123456000, time.FixedZone("UTC+2", 7200))
	formatted := domain.FormatUTC(ts)
	if !strings.HasSuffix(formatted, "Z") || !strings.HasPrefix(formatted, "2026-12-03T13:04:05") {
		t.Fatalf("unexpected FormatUTC output: %s", formatted)
	}
}

func TestNormalizePagingNeverOverflowsTheOffset(t *testing.T) {
	page, pageSize, offset := domain.NormalizePaging(math.MaxInt, 100)
	if page != domain.MaxPage || pageSize != 100 || offset != (domain.MaxPage-1)*100 || offset < 0 {
		t.Fatalf("NormalizePaging(MaxInt, 100) = %d, %d, %d", page, pageSize, offset)
	}
	if list := domain.NewPagedList([]int{}, page, pageSize, 10); list.HasNextPage || !list.HasPreviousPage {
		t.Fatalf("a page past the end has no next page: %+v", list)
	}
	if page, pageSize, offset := domain.NormalizePaging(-5, 0); page != 1 || pageSize != 1 || offset != 0 {
		t.Fatalf("NormalizePaging(-5, 0) = %d, %d, %d", page, pageSize, offset)
	}
}
