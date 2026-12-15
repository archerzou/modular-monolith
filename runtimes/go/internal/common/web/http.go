package web

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"runtime/debug"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/domain"
)

// ValidationErrorItem matches the RFC 7231/9457 ProblemDetails validation item contract.
type ValidationErrorItem struct {
	Code        string           `json:"code"`
	Description string           `json:"description"`
	Type        domain.ErrorType `json:"type"`
}

// ProblemDetails matches the RFC 7231/9457 ProblemDetails response envelope.
type ProblemDetails struct {
	Type   string                `json:"type"`
	Title  string                `json:"title"`
	Status int                   `json:"status"`
	Detail string                `json:"detail"`
	Errors []ValidationErrorItem `json:"errors,omitempty"`
}

// WriteJSON serializes a response payload as UTF-8 JSON with the given HTTP status code.
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// WriteProblem maps a domain.Error into an RFC 7231/9457 ProblemDetails JSON response.
func WriteProblem(w http.ResponseWriter, err domain.Error) {
	var problem ProblemDetails

	switch err.Type {
	case domain.ErrorTypeValidation:
		items := make([]ValidationErrorItem, 0, len(err.ValidationErrors))
		for _, ve := range err.ValidationErrors {
			items = append(items, ValidationErrorItem{
				Code:        ve.Code,
				Description: ve.Description,
				Type:        ve.Type,
			})
		}
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc7231#section-6.5.1",
			Title:  err.Code,
			Status: http.StatusBadRequest,
			Detail: err.Description,
			Errors: items,
		}
	case domain.ErrorTypeProblem:
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc7231#section-6.5.1",
			Title:  err.Code,
			Status: http.StatusBadRequest,
			Detail: err.Description,
		}
		if err.Code == requestTooLargeCode {
			problem.Type = "https://tools.ietf.org/html/rfc7231#section-6.5.11"
			problem.Status = http.StatusRequestEntityTooLarge
		}
	case domain.ErrorTypeNotFound:
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc7231#section-6.5.4",
			Title:  err.Code,
			Status: http.StatusNotFound,
			Detail: err.Description,
		}
	case domain.ErrorTypeConflict:
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc7231#section-6.5.8",
			Title:  err.Code,
			Status: http.StatusConflict,
			Detail: err.Description,
		}
	default:
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc7231#section-6.6.1",
			Title:  "Server failure",
			Status: http.StatusInternalServerError,
			Detail: "An unexpected error occurred.",
		}
	}

	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.WriteHeader(problem.Status)
	_ = json.NewEncoder(w).Encode(problem)
}

// WriteUnexpectedError writes a 500 ProblemDetails response for unexpected infrastructure errors.
func WriteUnexpectedError(w http.ResponseWriter, err error) {
	slog.Error("unexpected error while handling a request", "error", err)
	WriteProblem(w, domain.NewFailure("Server.Failure", "An unexpected error occurred."))
}

// MaxRequestBodyBytes caps every JSON request body. A larger body is refused with 413 before it is buffered.
const MaxRequestBodyBytes = 1 << 20

const requestTooLargeCode = "Request.TooLarge"

func requestTooLarge() domain.Error {
	return domain.NewProblem(requestTooLargeCode, "The request body exceeds the 1 MB limit.")
}

func invalidJSON() domain.Error {
	return domain.NewValidation(domain.NewValidationFieldError("Request.InvalidJson", "The request body is not valid JSON for this endpoint."))
}

// DecodeJSON decodes a required JSON request body into dst. A missing body, malformed JSON, a value of the
// wrong type, or null for a number, boolean or UUID field is a 400 Request.InvalidJson (spec §5.1). A body over
// MaxRequestBodyBytes is a 413 Request.TooLarge.
func DecodeJSON(r *http.Request, dst any) (domain.Error, bool) {
	return decode(r, dst, false)
}

// DecodeOptionalJSON is DecodeJSON for endpoints whose body may be empty: an empty body leaves dst at its defaults.
func DecodeOptionalJSON(r *http.Request, dst any) (domain.Error, bool) {
	return decode(r, dst, true)
}

func decode(r *http.Request, dst any, optional bool) (domain.Error, bool) {
	if r.Body == nil {
		return invalidJSON(), optional
	}
	defer func() { _ = r.Body.Close() }()
	body, err := io.ReadAll(http.MaxBytesReader(nil, r.Body, MaxRequestBodyBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			return requestTooLarge(), false
		}
		return invalidJSON(), false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		if optional {
			return domain.Error{}, true
		}
		return invalidJSON(), false
	}
	var raw any
	if json.Unmarshal(body, &raw) != nil || json.Unmarshal(body, dst) != nil || hasDisallowedNull(raw, reflect.TypeOf(dst)) {
		return invalidJSON(), false
	}
	return domain.Error{}, true
}

// hasDisallowedNull reports a JSON null where the target field is a number, boolean, UUID or struct. Strings,
// pointers, slices and maps accept null (it means "default").
func hasDisallowedNull(raw any, t reflect.Type) bool {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	switch value := raw.(type) {
	case map[string]any:
		if t.Kind() != reflect.Struct {
			return false
		}
		for i := range t.NumField() {
			field := t.Field(i)
			name, _, _ := strings.Cut(field.Tag.Get("json"), ",")
			if name == "" || name == "-" {
				continue
			}
			for key, v := range value {
				if !strings.EqualFold(key, name) {
					continue
				}
				if v == nil {
					switch field.Type.Kind() {
					case reflect.Pointer, reflect.Interface, reflect.Slice, reflect.Map, reflect.String:
					default:
						return true
					}
				} else if hasDisallowedNull(v, field.Type) {
					return true
				}
			}
		}
	case []any:
		if t.Kind() == reflect.Slice || t.Kind() == reflect.Array {
			for _, item := range value {
				if item == nil && t.Elem().Kind() == reflect.Struct || item != nil && hasDisallowedNull(item, t.Elem()) {
					return true
				}
			}
		}
	}
	return false
}

// ParsePathUUID parses a route parameter UUID. A value that is not a UUID matches no resource: 404 General.NotFound.
func ParsePathUUID(w http.ResponseWriter, r *http.Request, paramName string) (uuid.UUID, bool) {
	id, err := uuid.Parse(r.PathValue(paramName))
	if err != nil {
		WriteRoutingProblem(w, http.StatusNotFound)
		return uuid.Nil, false
	}
	return id, true
}

// WriteRoutingProblem writes the 404 General.NotFound or 405 General.MethodNotAllowed ProblemDetails body.
func WriteRoutingProblem(w http.ResponseWriter, status int) {
	problem := ProblemDetails{
		Type:   "https://tools.ietf.org/html/rfc9110#section-15.5.5",
		Title:  "General.NotFound",
		Status: http.StatusNotFound,
		Detail: "The requested resource was not found.",
	}
	if status == http.StatusMethodNotAllowed {
		problem = ProblemDetails{
			Type:   "https://tools.ietf.org/html/rfc9110#section-15.5.6",
			Title:  "General.MethodNotAllowed",
			Status: http.StatusMethodNotAllowed,
			Detail: "The HTTP method is not allowed for this resource.",
		}
	}
	w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
	w.WriteHeader(problem.Status)
	_ = json.NewEncoder(w).Encode(problem)
}

// CORSMiddleware applies allowed-origin CORS headers and handles OPTIONS preflight requests.
func CORSMiddleware(allowedOrigins []string, next http.Handler) http.Handler {
	originSet := make(map[string]struct{}, len(allowedOrigins))
	for _, o := range allowedOrigins {
		originSet[strings.TrimRight(o, "/")] = struct{}{}
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimRight(strings.TrimSpace(r.Header.Get("Origin")), "/")
		if origin != "" {
			if _, allowed := originSet[origin]; allowed {
				w.Header().Set("Access-Control-Allow-Origin", r.Header.Get("Origin"))
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				reqHeaders := r.Header.Get("Access-Control-Request-Headers")
				if reqHeaders == "" {
					reqHeaders = "Authorization, Content-Type, Accept, traceparent"
				}
				w.Header().Set("Access-Control-Allow-Headers", reqHeaders)
			}
		}

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}

		next.ServeHTTP(w, r)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (sr *statusRecorder) WriteHeader(code int) {
	sr.status = code
	sr.ResponseWriter.WriteHeader(code)
}

// routeKey carries a *string the Router fills with the matched "METHOD /pattern", so the
// request-duration metric is labelled by route template, never by raw path.
type routeKey struct{}

// recordRequestDuration records http.server.request.duration with the semantic-convention attributes.
func recordRequestDuration(telemetry *common.Telemetry, method, route string, status int, start time.Time) {
	if !telemetry.Exporting() {
		return
	}
	attrs := map[string]string{
		"http.request.method":       knownMethod(method),
		"http.response.status_code": strconv.Itoa(status),
	}
	if _, template, ok := strings.Cut(route, " "); ok {
		attrs["http.route"] = template
	}
	telemetry.Metrics().Record(common.MetricHTTPServerRequestDuration, time.Since(start).Seconds(), attrs)
}

// knownMethod keeps the method metric attribute bounded: any method outside the HTTP standard set is "_OTHER",
// as the OpenTelemetry semantic conventions require.
func knownMethod(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodPost, http.MethodPut, http.MethodPatch,
		http.MethodDelete, http.MethodConnect, http.MethodOptions, http.MethodTrace:
		return method
	default:
		return "_OTHER"
	}
}

// TraceAndRecoveryMiddleware extracts or generates W3C traceparent, recovers panics as 500 ProblemDetails, and records HTTP server spans.
func TraceAndRecoveryMiddleware(tracer *common.Telemetry, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		incomingTP := strings.TrimSpace(r.Header.Get("traceparent"))
		activeTP := ensureValidTraceParent(incomingTP)
		w.Header().Set("traceparent", activeTP)

		route := new(string)
		ctx := context.WithValue(common.WithTraceParent(r.Context(), activeTP), routeKey{}, route)
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		startUTC := time.Now().UTC()
		defer func() { recordRequestDuration(tracer, r.Method, *route, rec.status, startUTC) }()

		defer func() {
			if recovered := recover(); recovered != nil {
				slog.ErrorContext(ctx, "panic while handling a request",
					"method", r.Method, "path", r.URL.Path, "panic", recovered, "stack", string(debug.Stack()))
				WriteProblem(rec, domain.NewFailure("Server.Panic", "An unexpected error occurred."))
				if tracer != nil {
					tracer.RecordSpan(
						fmt.Sprintf("%s %s", r.Method, r.URL.Path),
						common.SpanKindServer,
						incomingTP,
						startUTC,
						time.Now().UTC(),
						map[string]string{
							"http.request.method":       r.Method,
							"url.path":                  r.URL.Path,
							"http.response.status_code": "500",
						},
						fmt.Sprintf("panic: %v", recovered),
					)
				}
			}
		}()

		next.ServeHTTP(rec, r.WithContext(ctx))

		if tracer.Exporting() {
			errMsg := ""
			if rec.status >= 500 {
				errMsg = fmt.Sprintf("HTTP %d", rec.status)
			}
			tracer.RecordSpan(
				fmt.Sprintf("%s %s", r.Method, r.URL.Path),
				common.SpanKindServer,
				incomingTP,
				startUTC,
				time.Now().UTC(),
				map[string]string{
					"http.request.method":       r.Method,
					"url.path":                  r.URL.Path,
					"http.response.status_code": fmt.Sprintf("%d", rec.status),
				},
				errMsg,
			)
		}
	})
}

func ensureValidTraceParent(tp string) string {
	parts := strings.Split(tp, "-")
	if len(parts) == 4 && len(parts[1]) == 32 && len(parts[2]) == 16 {
		if _, e1 := hex.DecodeString(parts[1]); e1 == nil {
			if _, e2 := hex.DecodeString(parts[2]); e2 == nil {
				return strings.ToLower(tp)
			}
		}
	}
	tb := make([]byte, 16)
	sb := make([]byte, 8)
	_, _ = rand.Read(tb)
	_, _ = rand.Read(sb)
	return fmt.Sprintf("00-%s-%s-01", hex.EncodeToString(tb), hex.EncodeToString(sb))
}
