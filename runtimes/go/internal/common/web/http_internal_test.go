package web

import (
	"net/http"
	"testing"
)

func TestKnownMethodBoundsTheMetricAttribute(t *testing.T) {
	for _, method := range []string{http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch, http.MethodOptions} {
		if got := knownMethod(method); got != method {
			t.Fatalf("knownMethod(%q) = %q", method, got)
		}
	}
	for _, method := range []string{"PROPFIND", "get", "X-RANDOM-1234"} {
		if got := knownMethod(method); got != "_OTHER" {
			t.Fatalf("knownMethod(%q) = %q, want _OTHER", method, got)
		}
	}
}
