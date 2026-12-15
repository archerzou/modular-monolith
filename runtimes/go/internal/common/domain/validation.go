package domain

import (
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/google/uuid"
)

// Validation rule names. A validation error code is "<Field>.<Rule>" (conformance spec §5.1).
const (
	RuleNotEmpty           = "NotEmpty"
	RuleMinLength          = "MinLength"
	RuleMaxLength          = "MaxLength"
	RuleLength             = "Length"
	RuleInvalidFormat      = "InvalidFormat"
	RuleGreaterThan        = "GreaterThan"
	RuleGreaterThanOrEqual = "GreaterThanOrEqual"
	RuleLessThanOrEqual    = "LessThanOrEqual"
	RuleOutOfRange         = "OutOfRange"
)

// Validator checks every field and keeps at most one error per field: the first rule that fails.
// Check rules in the order NotEmpty, length, format, numeric.
type Validator struct {
	errs   []Error
	failed map[string]bool
}

func NewValidator() *Validator {
	return &Validator{failed: map[string]bool{}}
}

// Rule records "<field>.<rule>" when ok is false and the field has no error yet.
func (v *Validator) Rule(field, rule string, ok bool, description string) *Validator {
	if ok || v.failed[field] {
		return v
	}
	v.failed[field] = true
	v.errs = append(v.errs, NewValidationFieldError(field+"."+rule, description))
	return v
}

// NotEmpty fails for a blank string.
func (v *Validator) NotEmpty(field, value string) *Validator {
	return v.Rule(field, RuleNotEmpty, strings.TrimSpace(value) != "", fmt.Sprintf("'%s' must not be empty.", field))
}

// NotEmptyUUID fails for the empty UUID.
func (v *Validator) NotEmptyUUID(field string, value uuid.UUID) *Validator {
	return v.Rule(field, RuleNotEmpty, value != uuid.Nil, fmt.Sprintf("'%s' must not be empty.", field))
}

func (v *Validator) MinLength(field, value string, minimum int) *Validator {
	return v.Rule(field, RuleMinLength, utf8.RuneCountInString(value) >= minimum,
		fmt.Sprintf("'%s' must be at least %d characters.", field, minimum))
}

func (v *Validator) MaxLength(field, value string, maximum int) *Validator {
	return v.Rule(field, RuleMaxLength, utf8.RuneCountInString(value) <= maximum,
		fmt.Sprintf("'%s' must be %d characters or fewer.", field, maximum))
}

func (v *Validator) Length(field, value string, exact int) *Validator {
	return v.Rule(field, RuleLength, utf8.RuneCountInString(value) == exact,
		fmt.Sprintf("'%s' must be %d characters.", field, exact))
}

func (v *Validator) Format(field string, ok bool) *Validator {
	return v.Rule(field, RuleInvalidFormat, ok, fmt.Sprintf("'%s' is not in the correct format.", field))
}

func (v *Validator) GreaterThan(field string, value, limit float64) *Validator {
	return v.Rule(field, RuleGreaterThan, value > limit, fmt.Sprintf("'%s' must be greater than %v.", field, limit))
}

func (v *Validator) LessThanOrEqual(field string, value, limit float64) *Validator {
	return v.Rule(field, RuleLessThanOrEqual, value <= limit,
		fmt.Sprintf("'%s' must be less than or equal to %v.", field, limit))
}

func (v *Validator) Between(field string, value, minimum, maximum float64) *Validator {
	return v.Rule(field, RuleOutOfRange, value >= minimum && value <= maximum,
		fmt.Sprintf("'%s' must be between %v and %v.", field, minimum, maximum))
}

// Err returns the General.Validation error when any rule failed.
func (v *Validator) Err() (Error, bool) {
	if len(v.errs) == 0 {
		return Error{}, false
	}
	return NewValidation(v.errs...), true
}

// GreaterThanZeroMoney checks an exact money amount is above zero.
func (v *Validator) GreaterThanZeroMoney(field string, value Money) *Validator {
	return v.Rule(field, RuleGreaterThan, value.IsPositive(), fmt.Sprintf("'%s' must be greater than 0.", field))
}
