package domain

import (
	"fmt"
	"time"

	"github.com/google/uuid"
)

// ErrorType classifies domain and validation failures for HTTP ProblemDetails mapping.
type ErrorType int

const (
	ErrorTypeFailure    ErrorType = 0
	ErrorTypeValidation ErrorType = 1
	ErrorTypeProblem    ErrorType = 2
	ErrorTypeNotFound   ErrorType = 3
	ErrorTypeConflict   ErrorType = 4
)

// Error represents an expected domain, application, or validation error.
type Error struct {
	Code             string    `json:"code"`
	Description      string    `json:"description"`
	Type             ErrorType `json:"type"`
	ValidationErrors []Error   `json:"-"`
}

func (e Error) Error() string {
	return fmt.Sprintf("%s: %s", e.Code, e.Description)
}

func (e Error) IsZero() bool {
	return e.Code == "" && e.Description == ""
}

func NewFailure(code, description string) Error {
	return Error{Code: code, Description: description, Type: ErrorTypeFailure}
}

func NewValidationFieldError(code, description string) Error {
	return Error{Code: code, Description: description, Type: ErrorTypeValidation}
}

func NewValidation(errs ...Error) Error {
	return Error{
		Code:             "General.Validation",
		Description:      "One or more validation errors occurred.",
		Type:             ErrorTypeValidation,
		ValidationErrors: errs,
	}
}

func NewProblem(code, description string) Error {
	return Error{Code: code, Description: description, Type: ErrorTypeProblem}
}

func NewNotFound(code, description string) Error {
	return Error{Code: code, Description: description, Type: ErrorTypeNotFound}
}

func NewConflict(code, description string) Error {
	return Error{Code: code, Description: description, Type: ErrorTypeConflict}
}

// Result represents the outcome of an operation that returns a value or a typed domain Error.
type Result[T any] struct {
	value     T
	err       Error
	isSuccess bool
}

func Success[T any](val T) Result[T] {
	return Result[T]{value: val, isSuccess: true}
}

func Failure[T any](err Error) Result[T] {
	return Result[T]{err: err, isSuccess: false}
}

func SuccessUnit() Result[struct{}] {
	return Result[struct{}]{isSuccess: true}
}

func FailureUnit(err Error) Result[struct{}] {
	return Result[struct{}]{err: err, isSuccess: false}
}

func (r Result[T]) IsSuccess() bool { return r.isSuccess }
func (r Result[T]) IsFailure() bool { return !r.isSuccess }
func (r Result[T]) Value() T        { return r.value }
func (r Result[T]) Error() Error    { return r.err }

// DomainEvent is implemented by all aggregate domain events persisted to the module outbox.
type DomainEvent interface {
	EventID() uuid.UUID
	OccurredOnUTC() time.Time
	EventType() string
}

// BaseDomainEvent carries common metadata for every domain event.
type BaseDomainEvent struct {
	ID            uuid.UUID `json:"id"`
	OccurredAtUTC time.Time `json:"occurredOnUtc"`
	Type          string    `json:"-"`
}

func NewBaseDomainEvent(eventType string) BaseDomainEvent {
	return BaseDomainEvent{
		ID:            uuid.Must(uuid.NewV7()),
		OccurredAtUTC: time.Now().UTC(),
		Type:          eventType,
	}
}

func (e BaseDomainEvent) EventID() uuid.UUID       { return e.ID }
func (e BaseDomainEvent) OccurredOnUTC() time.Time { return e.OccurredAtUTC }
func (e BaseDomainEvent) EventType() string        { return e.Type }

// Aggregate embeds domain event collection capabilities on aggregate roots.
type Aggregate struct {
	events []DomainEvent
}

func (a *Aggregate) Raise(evt DomainEvent) {
	a.events = append(a.events, evt)
}

func (a *Aggregate) DomainEvents() []DomainEvent {
	out := make([]DomainEvent, len(a.events))
	copy(out, a.events)
	return out
}

func (a *Aggregate) ClearDomainEvents() {
	a.events = nil
}

// FormatUTC formats a timestamp as an ISO-8601 UTC string.
func FormatUTC(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}
