package io.modularmonolith.common.web;

import io.modularmonolith.common.TrustedProxies;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.stream.Stream;
import org.springframework.http.server.PathContainer;
import org.springframework.http.server.RequestPath;
import org.springframework.web.filter.OncePerRequestFilter;
import org.springframework.web.util.pattern.PathPattern;
import org.springframework.web.util.pattern.PathPatternParser;

/**
 * Fixed-window rate limit per client IP on {@code POST /api/users/login} and {@code /api/users/register}
 * ({@code RateLimiting__AuthPermitLimit} per {@code RateLimiting__AuthWindowSeconds}). Over the limit the
 * request gets {@code 429} problem+json with {@code Retry-After}. The path is matched the way Spring MVC routes it
 * (percent-decoded, {@code ;} parameters ignored), so {@code /api/users/%6Cogin;x=1} is limited like login.
 */
public final class AuthRateLimiter extends OncePerRequestFilter {
    /** Login and register, with and without a trailing slash. */
    private static final List<PathPattern> LIMITED_PATHS = Stream.of(
                    "/api/users/login", "/api/users/login/", "/api/users/register", "/api/users/register/")
            .map(PathPatternParser.defaultInstance::parse)
            .toList();

    private record Window(long startNanos, int count) {
    }

    private final int permits;
    private final long windowNanos;
    private final Map<String, Window> windows = new ConcurrentHashMap<>();
    private final TrustedProxies trustedProxies;

    public AuthRateLimiter(int permits, Duration window) {
        this(permits, window, TrustedProxies.loopbackOnly());
    }

    public AuthRateLimiter(int permits, Duration window, TrustedProxies trustedProxies) {
        this.trustedProxies = trustedProxies;
        this.permits = Math.max(1, permits);
        this.windowNanos = Math.max(1, window.toNanos());
    }

    /** Takes a permit for {@code key}; returns 0 when allowed, otherwise the seconds until the window resets. */
    public long tryAcquire(String key, long nowNanos) {
        if (windows.size() > 10_000) {
            windows.values().removeIf(w -> nowNanos - w.startNanos() >= windowNanos);
        }
        Window updated = windows.compute(key, (k, w) -> w == null || nowNanos - w.startNanos() >= windowNanos
                ? new Window(nowNanos, 1)
                : new Window(w.startNanos(), w.count() + 1));
        if (updated.count() <= permits) {
            return 0;
        }
        long remaining = windowNanos - (nowNanos - updated.startNanos());
        return Math.max(1, (remaining + 999_999_999L) / 1_000_000_000L);
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !"POST".equalsIgnoreCase(request.getMethod()) || !isLimitedPath(request);
    }

    private static boolean isLimitedPath(HttpServletRequest request) {
        try {
            PathContainer path = RequestPath.parse(request.getRequestURI(), request.getContextPath())
                    .pathWithinApplication();
            return LIMITED_PATHS.stream().anyMatch(pattern -> pattern.matches(path));
        } catch (IllegalArgumentException malformed) {
            // A path that cannot be decoded is limited too rather than waved through.
            return true;
        }
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        // Every X-Forwarded-For header, in order, as one list: a second header line cannot hide the hops after it.
        Enumeration<String> forwardedHeaders = request.getHeaders("X-Forwarded-For");
        String forwardedFor = forwardedHeaders == null ? null : String.join(",", Collections.list(forwardedHeaders));
        String client = trustedProxies.clientIp(request.getRemoteAddr(), forwardedFor);
        long retryAfter = tryAcquire(client, System.nanoTime());
        if (retryAfter == 0) {
            chain.doFilter(request, response);
            return;
        }
        response.setStatus(429);
        response.setHeader("Retry-After", Long.toString(retryAfter));
        response.setContentType("application/problem+json");
        response.getOutputStream().write(("{\"type\":\"https://tools.ietf.org/html/rfc6585#section-4\","
                + "\"title\":\"Too many requests\",\"status\":429,"
                + "\"detail\":\"Too many attempts. Try again later.\"}").getBytes(StandardCharsets.UTF_8));
    }
}
