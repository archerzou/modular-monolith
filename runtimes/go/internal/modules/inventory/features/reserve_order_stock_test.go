package features

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestDescribeShortagesFitsTheRejectionReasonColumn(t *testing.T) {
	few := []string{"SKU 'A' requested 2 but only 1 available.", "SKU 'B' requested 3 but only 0 available."}
	if got := describeShortages(few); got != strings.Join(few, " ") {
		t.Fatalf("short reasons are joined unchanged, got %q", got)
	}

	many := make([]string, 0, 100)
	for i := range 100 {
		many = append(many, fmt.Sprintf("SKU 'SKU-%036d' requested 10000 but only 0 available.", i))
	}
	got := describeShortages(many)
	if utf8.RuneCountInString(got) > maxRejectionReasonLength {
		t.Fatalf("reason has %d characters, the column holds %d", utf8.RuneCountInString(got), maxRejectionReasonLength)
	}
	if !strings.HasPrefix(got, many[0]+" ") || !strings.HasSuffix(got, " more lines cannot be reserved.") {
		t.Fatalf("expected whole leading sentences and a count of the rest, got %q", got)
	}

	single := []string{strings.Repeat("x", maxRejectionReasonLength+1)}
	if got := describeShortages(single); got != "1 more line cannot be reserved." {
		t.Fatalf("a sentence that cannot fit is only counted, got %q", got)
	}
}
