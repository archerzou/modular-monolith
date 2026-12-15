package web_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/web"
)

func TestWriteJSONAndProblemVariants(t *testing.T) {
	rec := httptest.NewRecorder()
	web.WriteJSON(rec, http.StatusCreated, map[string]string{"ok": "yes"})
	if rec.Code != http.StatusCreated || !strings.Contains(rec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("unexpected WriteJSON response: code=%d ct=%s", rec.Code, rec.Header().Get("Content-Type"))
	}

	cases := []struct {
		err        domain.Error
		wantStatus int
		wantErrors int
	}{
		{domain.NewValidation(domain.NewValidationFieldError("F.Bad", "bad")), http.StatusBadRequest, 1},
		{domain.NewProblem("Dom.Prob", "problem"), http.StatusBadRequest, 0},
		{domain.NewNotFound("Dom.Missing", "missing"), http.StatusNotFound, 0},
		{domain.NewConflict("Dom.Conflict", "conflict"), http.StatusConflict, 0},
		{domain.NewFailure("Srv.Fail", "fail"), http.StatusInternalServerError, 0},
	}

	for _, tc := range cases {
		w := httptest.NewRecorder()
		web.WriteProblem(w, tc.err)
		if w.Code != tc.wantStatus {
			t.Fatalf("WriteProblem(%v) status=%d want %d", tc.err.Type, w.Code, tc.wantStatus)
		}
		var pd web.ProblemDetails
		if err := json.Unmarshal(w.Body.Bytes(), &pd); err != nil {
			t.Fatalf("invalid ProblemDetails JSON: %v", err)
		}
		if pd.Status != tc.wantStatus || len(pd.Errors) != tc.wantErrors {
			t.Fatalf("unexpected ProblemDetails: %+v", pd)
		}
	}

	w := httptest.NewRecorder()
	web.WriteUnexpectedError(w, errors.New("db down"))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("WriteUnexpectedError status=%d want 500", w.Code)
	}
}

func TestDecodeJSONAndParsePathUUID(t *testing.T) {
	type payload struct {
		Name string `json:"name"`
	}

	// Nil body
	rNil := &http.Request{Body: nil}
	var p payload
	if verr, ok := web.DecodeJSON(rNil, &p); ok || verr.Type != domain.ErrorTypeValidation {
		t.Fatal("expected DecodeJSON nil body to fail validation")
	}
	if _, ok := web.DecodeOptionalJSON(rNil, &p); !ok {
		t.Fatal("expected DecodeOptionalJSON nil body to succeed")
	}

	// Empty EOF body
	rEmpty := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(nil))
	if verr, ok := web.DecodeJSON(rEmpty, &p); ok || verr.Type != domain.ErrorTypeValidation {
		t.Fatal("expected DecodeJSON empty body to fail validation")
	}
	rEmpty2 := httptest.NewRequest(http.MethodPost, "/", bytes.NewReader(nil))
	if _, ok := web.DecodeOptionalJSON(rEmpty2, &p); !ok {
		t.Fatal("expected DecodeOptionalJSON empty body to succeed")
	}

	// Malformed JSON
	rBad := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("{bad"))
	if verr, ok := web.DecodeJSON(rBad, &p); ok || verr.Type != domain.ErrorTypeValidation {
		t.Fatal("expected DecodeJSON malformed JSON to fail")
	}
	rBad2 := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("{bad"))
	if verr, ok := web.DecodeOptionalJSON(rBad2, &p); ok || verr.Type != domain.ErrorTypeValidation {
		t.Fatal("expected DecodeOptionalJSON malformed JSON to fail")
	}

	// Valid JSON
	rGood := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"modular_monolith"}`))
	if _, ok := web.DecodeJSON(rGood, &p); !ok || p.Name != "modular_monolith" {
		t.Fatalf("DecodeJSON failed: %+v", p)
	}
	p = payload{}
	rGood2 := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(`{"name":"opt"}`))
	if _, ok := web.DecodeOptionalJSON(rGood2, &p); !ok || p.Name != "opt" {
		t.Fatalf("DecodeOptionalJSON failed: %+v", p)
	}

	// ParsePathUUID
	mux := http.NewServeMux()
	validID := uuid.New()
	mux.HandleFunc("GET /items/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, ok := web.ParsePathUUID(w, r, "id")
		if !ok {
			return
		}
		web.WriteJSON(w, http.StatusOK, map[string]string{"id": id.String()})
	})

	wBad := httptest.NewRecorder()
	mux.ServeHTTP(wBad, httptest.NewRequest(http.MethodGet, "/items/not-a-uuid", nil))
	if wBad.Code != http.StatusNotFound || !strings.Contains(wBad.Body.String(), "General.NotFound") {
		t.Fatalf("expected 404 General.NotFound for invalid UUID, got %d %s", wBad.Code, wBad.Body.String())
	}

	wNil := httptest.NewRecorder()
	mux.ServeHTTP(wNil, httptest.NewRequest(http.MethodGet, "/items/"+uuid.Nil.String(), nil))
	if wNil.Code != http.StatusOK {
		t.Fatalf("expected the nil UUID to reach the handler (its validation decides), got %d", wNil.Code)
	}

	wGood := httptest.NewRecorder()
	mux.ServeHTTP(wGood, httptest.NewRequest(http.MethodGet, "/items/"+validID.String(), nil))
	if wGood.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid UUID, got %d", wGood.Code)
	}
}

func TestCORSAndTraceAndRecoveryMiddleware(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/panic":
			panic("boom")
		case "/err500":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusOK)
		}
	})

	h := web.CORSMiddleware(
		[]string{"http://localhost:3000/"},
		web.TraceAndRecoveryMiddleware(nil, inner),
	)

	// Allowed origin + OPTIONS preflight with default headers
	optReq := httptest.NewRequest(http.MethodOptions, "/api/test", nil)
	optReq.Header.Set("Origin", "http://localhost:3000")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, optReq)
	if w.Code != http.StatusNoContent || w.Header().Get("Access-Control-Allow-Origin") != "http://localhost:3000" {
		t.Fatalf("unexpected CORS preflight response: code=%d headers=%v", w.Code, w.Header())
	}

	// Allowed origin + explicit Access-Control-Request-Headers + valid incoming traceparent
	const validTP = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	okReq := httptest.NewRequest(http.MethodGet, "/ok", nil)
	okReq.Header.Set("Origin", "http://localhost:3000")
	okReq.Header.Set("Access-Control-Request-Headers", "X-Custom")
	okReq.Header.Set("traceparent", validTP)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, okReq)
	if w.Code != http.StatusOK || w.Header().Get("traceparent") != validTP || w.Header().Get("Access-Control-Allow-Headers") != "X-Custom" {
		t.Fatalf("unexpected normal response: code=%d tp=%s", w.Code, w.Header().Get("traceparent"))
	}

	// 500 status records error span & generates new traceparent for invalid header
	errReq := httptest.NewRequest(http.MethodGet, "/err500", nil)
	errReq.Header.Set("traceparent", "invalid")
	w = httptest.NewRecorder()
	h.ServeHTTP(w, errReq)
	if w.Code != http.StatusInternalServerError || !strings.HasPrefix(w.Header().Get("traceparent"), "00-") {
		t.Fatalf("unexpected 500 response: code=%d tp=%s", w.Code, w.Header().Get("traceparent"))
	}

	// Panic recovery returns 500 ProblemDetails & records panic span
	panicReq := httptest.NewRequest(http.MethodGet, "/panic", nil)
	w = httptest.NewRecorder()
	h.ServeHTTP(w, panicReq)
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "Server failure") {
		t.Fatalf("unexpected panic recovery: code=%d body=%s", w.Code, w.Body.String())
	}

	// With telemetry enabled the panic is recorded as a server span and still answered with ProblemDetails.
	traced := web.TraceAndRecoveryMiddleware(common.NewTelemetry(common.Config{OtelServiceName: "test", OtelHttpEndpoint: "http://127.0.0.1:1"}), inner)
	w = httptest.NewRecorder()
	traced.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/panic", nil))
	if w.Code != http.StatusInternalServerError || !strings.Contains(w.Body.String(), "Server failure") {
		t.Fatalf("unexpected traced panic recovery: code=%d body=%s", w.Code, w.Body.String())
	}
}

func TestDecodeJSONRejectsNullForValueFieldsAndWrongTypes(t *testing.T) {
	type line struct {
		ProductID uuid.UUID `json:"productId"`
		Quantity  int       `json:"quantity"`
	}
	type payload struct {
		Name     string  `json:"name"`
		Note     *string `json:"note"`
		Price    float64 `json:"price"`
		Items    []line  `json:"items"`
		Internal string  `json:"-"`
		Untagged int
	}
	decode := func(body string) bool {
		var p payload
		_, ok := web.DecodeJSON(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)), &p)
		return ok
	}
	accepted := []string{
		`{"name":null,"note":null,"items":null,"price":1}`,
		`{"NAME":"case-insensitive","items":[{"productId":"` + uuid.NewString() + `","quantity":1}]}`,
		`{"unknown":null}`,
	}
	for _, body := range accepted {
		if !decode(body) {
			t.Errorf("expected %s to decode", body)
		}
	}
	rejected := []string{
		`{"price":null}`,
		`{"price":"ten"}`,
		`{"name":5}`,
		`{"items":[null]}`,
		`{"items":[{"productId":null,"quantity":1}]}`,
		`{"items":[{"productId":"x","quantity":1}]}`,
		`{"items":[{"productId":"` + uuid.NewString() + `","quantity":null}]}`,
	}
	for _, body := range rejected {
		var p payload
		verr, ok := web.DecodeJSON(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(body)), &p)
		if ok || len(verr.ValidationErrors) != 1 || verr.ValidationErrors[0].Code != "Request.InvalidJson" {
			t.Errorf("expected %s to be Request.InvalidJson, got %+v", body, verr)
		}
	}
}

func TestRouterAnswersUnknownRoutesAndMethodsWithProblemDetails(t *testing.T) {
	router := web.NewRouter()
	router.Handle("GET /api/items", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) })
	cases := []struct {
		method, path, title string
		status              int
	}{
		{http.MethodGet, "/api/items", "", http.StatusOK},
		{http.MethodGet, "/api/missing", "General.NotFound", http.StatusNotFound},
		{http.MethodDelete, "/api/items", "General.MethodNotAllowed", http.StatusMethodNotAllowed},
	}
	for _, c := range cases {
		w := httptest.NewRecorder()
		router.ServeHTTP(w, httptest.NewRequest(c.method, c.path, nil))
		if w.Code != c.status || !strings.Contains(w.Body.String(), c.title) {
			t.Errorf("%s %s: got %d %s", c.method, c.path, w.Code, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodDelete, "/api/items", nil))
	if w.Header().Get("Allow") == "" {
		t.Error("expected the 405 to keep the Allow header")
	}
}

func TestRouterRejectsMalformedPatternsAndKeepsMuxRedirects(t *testing.T) {
	router := web.NewRouter()
	router.Handle("GET /api/things", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })

	// The mux cleans "/api/x/../things" with a redirect; the router passes it through untouched.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/x/../things", nil))
	if rec.Code != http.StatusTemporaryRedirect || rec.Header().Get("Location") != "/api/things" {
		t.Fatalf("expected a redirect to the clean path, got %d %q", rec.Code, rec.Header().Get("Location"))
	}

	defer func() {
		if recover() == nil {
			t.Fatal("expected a panic for a pattern without a method")
		}
	}()
	router.Handle("/api/no-method", func(http.ResponseWriter, *http.Request) {})
}

func TestDecodeJSONRefusesABodyOverTheLimitWith413(t *testing.T) {
	type payload struct {
		Name string `json:"name"`
	}
	var p payload
	big := `{"name":"` + strings.Repeat("x", web.MaxRequestBodyBytes) + `"}`
	verr, ok := web.DecodeJSON(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(big)), &p)
	if ok {
		t.Fatal("a body over the limit must be refused")
	}
	w := httptest.NewRecorder()
	web.WriteProblem(w, verr)
	if w.Code != http.StatusRequestEntityTooLarge || !strings.Contains(w.Body.String(), "Request.TooLarge") {
		t.Fatalf("expected 413 Request.TooLarge, got %d %s", w.Code, w.Body.String())
	}

	atLimit := `{"name":"` + strings.Repeat("x", web.MaxRequestBodyBytes-12) + `"}`
	if _, ok := web.DecodeJSON(httptest.NewRequest(http.MethodPost, "/", strings.NewReader(atLimit)), &p); !ok {
		t.Fatal("a body within the limit must decode")
	}
}

func TestRecoveredPanicIsLoggedWithItsStack(t *testing.T) {
	var logs bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	defer slog.SetDefault(previous)

	h := web.TraceAndRecoveryMiddleware(nil, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("boom") }))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/panic", nil))
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500, got %d", w.Code)
	}
	if out := logs.String(); !strings.Contains(out, "panic=boom") || !strings.Contains(out, "stack=") || !strings.Contains(out, "path=/panic") {
		t.Fatalf("expected the panic, path and stack in the log, got %q", out)
	}
}
