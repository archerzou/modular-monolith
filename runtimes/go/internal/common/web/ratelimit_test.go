package web

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestRateLimiterAnswers429WithRetryAfterPerClient(t *testing.T) {
	limiter := NewRateLimiter(2, time.Minute)
	handler := limiter.Limit(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

	call := func(remoteAddr string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/api/users/login", nil)
		req.RemoteAddr = remoteAddr
		rec := httptest.NewRecorder()
		handler(rec, req)
		return rec
	}

	for i := range 2 {
		if rec := call("10.0.0.1:5000"); rec.Code != http.StatusNoContent {
			t.Fatalf("call %d: got %d, want 204", i, rec.Code)
		}
	}
	rec := call("10.0.0.1:6000")
	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("third call from the same IP: got %d, want 429", rec.Code)
	}
	if seconds, err := strconv.Atoi(rec.Header().Get("Retry-After")); err != nil || seconds < 1 || seconds > 60 {
		t.Fatalf("Retry-After = %q, want 1..60 seconds", rec.Header().Get("Retry-After"))
	}
	var problem ProblemDetails
	if err := json.NewDecoder(rec.Body).Decode(&problem); err != nil || problem.Status != http.StatusTooManyRequests {
		t.Fatalf("problem details = %+v (%v)", problem, err)
	}

	// Another client has its own window, and an address without a port is used as-is.
	if rec := call("10.0.0.2"); rec.Code != http.StatusNoContent {
		t.Fatalf("other client: got %d, want 204", rec.Code)
	}
}

func TestRateLimiterResetsWindowAndEvictsExpiredClients(t *testing.T) {
	limiter := NewRateLimiter(0, 0) // clamped to 1 permit per second
	start := time.Unix(1_000, 0)
	if _, ok := limiter.allow("a", start); !ok {
		t.Fatal("first request must pass")
	}
	if _, ok := limiter.allow("a", start.Add(500*time.Millisecond)); ok {
		t.Fatal("second request in the same window must be limited")
	}
	if _, ok := limiter.allow("a", start.Add(time.Second)); !ok {
		t.Fatal("a new window must allow the request again")
	}

	for i := range 10_001 {
		limiter.allow("client-"+strconv.Itoa(i), start)
	}
	limiter.allow("late", start.Add(2*time.Second))
	if len(limiter.windows) != 1 {
		t.Fatalf("expired windows were not evicted: %d left", len(limiter.windows))
	}
}

func TestRouterRoutesListsMappedEndpoints(t *testing.T) {
	router := NewRouter()
	router.Handle("GET /api/things/{id}", func(http.ResponseWriter, *http.Request) {})
	routes := router.Routes()
	if len(routes) != 1 || routes[0].Method != http.MethodGet || routes[0].Path != "/api/things/{id}" {
		t.Fatalf("routes = %+v", routes)
	}
	routes[0].Path = "changed"
	if router.Routes()[0].Path != "/api/things/{id}" {
		t.Fatal("Routes must return a copy")
	}
}
