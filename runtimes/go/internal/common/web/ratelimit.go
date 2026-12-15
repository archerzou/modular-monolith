package web

import (
	"encoding/json"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// RateLimiter is a fixed-window limit per client IP, used on the anonymous login and register endpoints.
type RateLimiter struct {
	permits int
	window  time.Duration

	mu      sync.Mutex
	windows map[string]*fixedWindow
	proxies *TrustedProxies
}

type fixedWindow struct {
	start time.Time
	count int
}

func NewRateLimiter(permits int, window time.Duration) *RateLimiter {
	return &RateLimiter{permits: max(1, permits), window: max(time.Second, window), windows: map[string]*fixedWindow{}}
}

// WithTrustedProxies keys the limit on the client behind these proxies instead of the socket peer.
func (l *RateLimiter) WithTrustedProxies(proxies *TrustedProxies) *RateLimiter {
	l.proxies = proxies
	return l
}

// Limit answers 429 with Retry-After once a client used up the current window.
func (l *RateLimiter) Limit(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if retryAfter, ok := l.allow(l.proxies.ClientIP(r), time.Now()); !ok {
			w.Header().Set("Retry-After", strconv.Itoa(int(retryAfter.Seconds()+0.999)))
			w.Header().Set("Content-Type", "application/problem+json; charset=utf-8")
			w.WriteHeader(http.StatusTooManyRequests)
			_ = json.NewEncoder(w).Encode(ProblemDetails{
				Type:   "https://tools.ietf.org/html/rfc6585#section-4",
				Title:  "Too many requests",
				Status: http.StatusTooManyRequests,
				Detail: "Too many attempts. Try again later.",
			})
			return
		}
		next(w, r)
	}
}

func (l *RateLimiter) allow(key string, now time.Time) (time.Duration, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()

	win, ok := l.windows[key]
	if !ok || now.Sub(win.start) >= l.window {
		if len(l.windows) > 10_000 {
			l.evictExpired(now)
		}
		l.windows[key] = &fixedWindow{start: now, count: 1}
		return 0, true
	}
	if win.count >= l.permits {
		return win.start.Add(l.window).Sub(now), false
	}
	win.count++
	return 0, true
}

func (l *RateLimiter) evictExpired(now time.Time) {
	for key, win := range l.windows {
		if now.Sub(win.start) >= l.window {
			delete(l.windows, key)
		}
	}
}
