package domain

import (
	"bytes"
	"database/sql/driver"
	"errors"
	"fmt"

	"github.com/shopspring/decimal"
)

// Money is an exact decimal amount rounded to 2 places with banker's rounding (conformance spec §5.1).
// It never goes through binary floating point: JSON numbers are parsed from their text, and PostgreSQL
// numeric(18,2) values are read and written as text.
type Money struct {
	amount decimal.Decimal
}

// MoneyScale is the number of decimal places every stored amount keeps.
const MoneyScale = 2

// maxMoneyJSONLength and maxMoneyExponent bound a JSON amount before any arithmetic, so rounding never works
// on a huge coefficient or exponent. Both are far beyond anything numeric(18,2) can store.
const (
	maxMoneyJSONLength = 64
	maxMoneyExponent   = 64
)

var (
	errMoneyNotANumber  = errors.New("money must be a JSON number")
	errMoneyOutOfBounds = errors.New("money has too many digits or too large an exponent")
)

// RoundMoney rounds an amount to 2 places, half to even: 12.345 -> 12.34, 12.355 -> 12.36.
func RoundMoney(amount Money) Money {
	return Money{amount: amount.amount.RoundBank(MoneyScale)}
}

// ParseMoney parses a decimal string exactly (no rounding).
func ParseMoney(value string) (Money, error) {
	d, err := decimal.NewFromString(value)
	if err != nil {
		return Money{}, fmt.Errorf("parse money %q: %w", value, err)
	}
	return Money{amount: d}, nil
}

// MustMoney parses a decimal literal and panics on a malformed one (for constants and seed data).
func MustMoney(value string) Money {
	m, err := ParseMoney(value)
	if err != nil {
		panic(err)
	}
	return m
}

// Mul multiplies the amount by a whole quantity.
func (m Money) Mul(quantity int) Money {
	return Money{amount: m.amount.Mul(decimal.NewFromInt(int64(quantity)))}
}

// Add returns the sum of two amounts.
func (m Money) Add(other Money) Money {
	return Money{amount: m.amount.Add(other.amount)}
}

// IsPositive reports whether the amount is greater than zero.
func (m Money) IsPositive() bool {
	return m.amount.IsPositive()
}

// Equal reports whether two amounts are numerically equal (10.0 equals 10.00).
func (m Money) Equal(other Money) bool {
	return m.amount.Equal(other.amount)
}

// String renders the amount with exactly 2 decimal places.
func (m Money) String() string {
	return m.amount.StringFixedBank(MoneyScale)
}

// MarshalJSON writes the amount as a JSON number with 2 decimal places.
func (m Money) MarshalJSON() ([]byte, error) {
	return []byte(m.String()), nil
}

// UnmarshalJSON reads a JSON number exactly. A string, boolean or null is rejected (spec §5.1: unreadable body), and
// so is a number with more than 64 characters or an exponent beyond ±64.
func (m *Money) UnmarshalJSON(data []byte) error {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || (data[0] != '-' && (data[0] < '0' || data[0] > '9')) {
		return errMoneyNotANumber
	}
	if len(data) > maxMoneyJSONLength {
		return errMoneyOutOfBounds
	}
	parsed, err := ParseMoney(string(data))
	if err != nil {
		return err
	}
	if exp := parsed.amount.Exponent(); exp < -maxMoneyExponent || exp > maxMoneyExponent {
		return errMoneyOutOfBounds
	}
	*m = parsed
	return nil
}

// Scan reads a PostgreSQL numeric value.
func (m *Money) Scan(value any) error {
	var d decimal.Decimal
	if err := d.Scan(value); err != nil {
		return fmt.Errorf("scan money: %w", err)
	}
	m.amount = d
	return nil
}

// Value writes the amount as numeric text.
func (m Money) Value() (driver.Value, error) {
	return m.amount.String(), nil
}
