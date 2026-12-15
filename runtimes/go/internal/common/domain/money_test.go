package domain_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

func TestMoneyIsExactAndUsesBankersRounding(t *testing.T) {
	// 0.1 + 0.2 is not 0.3 in binary floating point; it must be in money arithmetic.
	sum := domain.MustMoney("0.1").Add(domain.MustMoney("0.2"))
	if !sum.Equal(domain.MustMoney("0.3")) || sum.String() != "0.30" {
		t.Fatalf("0.1 + 0.2 = %s, want 0.30", sum)
	}
	line := domain.RoundMoney(domain.MustMoney("19.99").Mul(3))
	if line.String() != "59.97" {
		t.Fatalf("19.99 * 3 = %s, want 59.97", line)
	}
	if !domain.MustMoney("0.01").IsPositive() || domain.MustMoney("0").IsPositive() || domain.MustMoney("-5").IsPositive() {
		t.Fatal("IsPositive is wrong")
	}
}

func TestMoneyJSONReadsNumbersExactlyAndRejectsOtherTypes(t *testing.T) {
	var body struct {
		Price domain.Money `json:"price"`
	}
	if err := json.Unmarshal([]byte(`{"price": 12.345}`), &body); err != nil {
		t.Fatalf("unmarshal number: %v", err)
	}
	if got := domain.RoundMoney(body.Price).String(); got != "12.34" {
		t.Fatalf("12.345 rounds to %s, want 12.34", got)
	}
	if err := json.Unmarshal([]byte(`{"price": -0.5}`), &body); err != nil || body.Price.String() != "-0.50" {
		t.Fatalf("negative number: %v %s", err, body.Price)
	}
	for _, bad := range []string{`{"price": "12.34"}`, `{"price": true}`, `{"price": {}}`, `{"price": 1e}`} {
		if err := json.Unmarshal([]byte(bad), &body); err == nil {
			t.Fatalf("%s should be rejected", bad)
		}
	}
	for _, huge := range []string{`{"price": 1e-2000000000}`, `{"price": 1e65}`, `{"price": 0.` + strings.Repeat("1", 70) + `}`} {
		if err := json.Unmarshal([]byte(huge), &body); err == nil {
			t.Fatalf("%s should be rejected before it is rounded", huge)
		}
	}
	if err := json.Unmarshal([]byte(`{"price": 1.5e2}`), &body); err != nil || body.Price.String() != "150.00" {
		t.Fatalf("1.5e2 = %s, %v", body.Price, err)
	}
	var direct domain.Money
	if err := direct.UnmarshalJSON([]byte("-")); err == nil {
		t.Fatal("a lone minus sign is not a number")
	}
	out, err := json.Marshal(struct {
		Price domain.Money `json:"price"`
	}{domain.MustMoney("4250.5")})
	if err != nil || string(out) != `{"price":4250.50}` {
		t.Fatalf("marshal = %s, %v", out, err)
	}
}

func TestMoneyDatabaseRoundTrip(t *testing.T) {
	var m domain.Money
	for _, raw := range []any{"575.00", []byte("575"), int64(575)} {
		if err := m.Scan(raw); err != nil || !m.Equal(domain.MustMoney("575")) {
			t.Fatalf("Scan(%v) = %s, %v", raw, m, err)
		}
	}
	if err := m.Scan("not-a-number"); err == nil {
		t.Fatal("Scan of a malformed value should fail")
	}
	v, err := domain.MustMoney("12.30").Value()
	if err != nil || v != "12.3" {
		t.Fatalf("Value() = %v, %v", v, err)
	}
	if _, err := domain.ParseMoney("abc"); err == nil {
		t.Fatal("ParseMoney should reject text")
	}
	defer func() {
		if recover() == nil {
			t.Fatal("MustMoney should panic on a malformed literal")
		}
	}()
	domain.MustMoney("abc")
}
