package outbox

import (
	"context"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestTruncateKeepsValidUTF8(t *testing.T) {
	if got := truncate("short"); got != "short" {
		t.Fatalf("short text must be kept, got %q", got)
	}
	// "é" is two bytes, so a cut at maxErrorLength would land inside it.
	long := strings.Repeat("a", maxErrorLength-1) + strings.Repeat("é", 10)
	got := truncate(long)
	if !utf8.ValidString(got) || len(got) > maxErrorLength || len(got) != maxErrorLength-1 {
		t.Fatalf("expected %d valid bytes, got %d (valid=%t)", maxErrorLength-1, len(got), utf8.ValidString(got))
	}
	if got := truncate("bad \xff byte"); !utf8.ValidString(got) {
		t.Fatalf("invalid UTF-8 must be replaced, got %q", got)
	}
}

func TestDispatchRecoveringTurnsAPanicIntoAnError(t *testing.T) {
	panicking := Handler{Name: "Panicking", Dispatch: func(context.Context, []byte) error { panic("handler bug") }}
	if err := dispatchRecovering(context.Background(), panicking, nil); err == nil || !strings.Contains(err.Error(), "Panicking panicked: handler bug") {
		t.Fatalf("expected the panic as an error, got %v", err)
	}
	failing := Handler{Name: "Failing", Dispatch: func(context.Context, []byte) error { return errors.New("boom") }}
	if err := dispatchRecovering(context.Background(), failing, nil); err == nil || err.Error() != "boom" {
		t.Fatalf("an ordinary error must pass through, got %v", err)
	}
}
