package web

import (
	"net/http"
	"regexp"
	"strings"
)

// Route is one mapped endpoint.
type Route struct {
	Method string
	Path   string
}

// Router maps endpoints on an http.ServeMux and remembers them, so the OpenAPI
// document is built from the routes that actually exist.
type Router struct {
	mux    *http.ServeMux
	routes []Route
}

func NewRouter() *Router {
	return &Router{mux: http.NewServeMux()}
}

// Handle maps "METHOD /path" to h.
func (r *Router) Handle(pattern string, h http.HandlerFunc) {
	method, path, ok := strings.Cut(pattern, " ")
	if !ok {
		panic("route pattern must be \"METHOD /path\": " + pattern)
	}
	r.mux.HandleFunc(pattern, h)
	r.routes = append(r.routes, Route{Method: method, Path: path})
}

// ServeHTTP dispatches to the matching route. Unknown paths and unsupported methods get a ProblemDetails body.
func (r *Router) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	h, pattern := r.mux.Handler(req)
	if route, ok := req.Context().Value(routeKey{}).(*string); ok {
		*route = pattern
	}
	if pattern != "" {
		r.mux.ServeHTTP(w, req)
		return
	}
	// The mux's own fallback knows whether this is a 404 or a 405 (and sets Allow); keep its headers, replace its body.
	probe := &statusProbe{header: w.Header()}
	h.ServeHTTP(probe, req)
	if probe.status == http.StatusMethodNotAllowed {
		WriteRoutingProblem(w, http.StatusMethodNotAllowed)
		return
	}
	if probe.status == http.StatusNotFound {
		WriteRoutingProblem(w, http.StatusNotFound)
		return
	}
	r.mux.ServeHTTP(w, req)
}

type statusProbe struct {
	header http.Header
	status int
}

func (p *statusProbe) Header() http.Header { return p.header }

func (p *statusProbe) Write(b []byte) (int, error) { return len(b), nil }

func (p *statusProbe) WriteHeader(status int) { p.status = status }

// Routes returns every mapped endpoint.
func (r *Router) Routes() []Route {
	return append([]Route(nil), r.routes...)
}

var pathParam = regexp.MustCompile(`\{(\w+)\}`)

// OpenAPI returns an OpenAPI 3 document listing every mapped route, tagged by its module segment.
func (r *Router) OpenAPI(title, version string) map[string]any {
	paths := map[string]map[string]any{}
	for _, route := range r.routes {
		item, ok := paths[route.Path]
		if !ok {
			item = map[string]any{}
			paths[route.Path] = item
		}

		op := map[string]any{
			"operationId": operationID(route),
			"tags":        []string{tagFor(route.Path)},
			"responses":   map[string]any{"200": map[string]any{"description": "Success"}},
		}
		if params := pathParam.FindAllStringSubmatch(route.Path, -1); len(params) > 0 {
			list := make([]map[string]any, 0, len(params))
			for _, p := range params {
				list = append(list, map[string]any{"name": p[1], "in": "path", "required": true, "schema": map[string]any{"type": "string"}})
			}
			op["parameters"] = list
		}
		item[strings.ToLower(route.Method)] = op
	}

	return map[string]any{
		"openapi": "3.0.3",
		"info":    map[string]any{"title": title, "version": version},
		"paths":   paths,
	}
}

func tagFor(path string) string {
	segments := strings.Split(strings.Trim(path, "/"), "/")
	if len(segments) >= 2 && segments[0] == "api" {
		return strings.ToUpper(segments[1][:1]) + segments[1][1:]
	}
	return "System"
}

func operationID(route Route) string {
	var b strings.Builder
	b.WriteString(strings.ToLower(route.Method))
	for _, segment := range strings.FieldsFunc(pathParam.ReplaceAllString(route.Path, "by-$1"), func(r rune) bool { return r == '/' || r == '-' }) {
		b.WriteString(strings.ToUpper(segment[:1]) + segment[1:])
	}
	return b.String()
}
