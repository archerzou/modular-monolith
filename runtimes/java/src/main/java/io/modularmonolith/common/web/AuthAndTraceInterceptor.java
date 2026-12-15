package io.modularmonolith.common.web;

import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.RequestAuthenticator;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.telemetry.Metrics;
import io.modularmonolith.common.telemetry.TraceContext;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import java.util.HashMap;
import java.util.Map;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.HandlerMapping;

public final class AuthAndTraceInterceptor implements HandlerInterceptor {
    private static final String ATTR_SPAN = "io.modularmonolith.httpSpan";
    private static final String ATTR_STARTED = "io.modularmonolith.httpStartedNanos";

    private final RequestAuthenticator authenticator;

    public AuthAndTraceInterceptor(RequestAuthenticator authenticator) {
        this.authenticator = authenticator;
    }

    @Override
    public boolean preHandle(HttpServletRequest request, HttpServletResponse response, Object handler) {
        if (Metrics.global().isRecording()) {
            request.setAttribute(ATTR_STARTED, System.nanoTime());
        }
        // Without a collector the span only propagates the trace context (response header, outbox rows).
        boolean recording = TraceContext.isRecording();
        String incomingTraceParent = request.getHeader("traceparent");
        TraceContext.SpanScope span = TraceContext.startSpan(
                recording ? request.getMethod() + " " + request.getRequestURI() : "",
                TraceContext.SpanKind.SERVER,
                incomingTraceParent,
                recording
                        ? Map.of("http.request.method", request.getMethod(), "url.path", request.getRequestURI())
                        : Map.of());
        request.setAttribute(ATTR_SPAN, span);
        response.setHeader("traceparent", span.context().toTraceParent());

        if ("OPTIONS".equalsIgnoreCase(request.getMethod())) {
            return true;
        }

        if (!(handler instanceof HandlerMethod handlerMethod)) {
            return true;
        }

        RequirePermission requirePermission = handlerMethod.getMethodAnnotation(RequirePermission.class);
        if (requirePermission == null) {
            return true;
        }

        String authHeader = request.getHeader("Authorization");
        RequestAuthenticator.AuthResult authResult = authenticator.authenticate(authHeader);
        if (authResult.status() != RequestAuthenticator.Status.AUTHORIZED || authResult.user() == null) {
            return reject(request, response, HttpServletResponse.SC_UNAUTHORIZED);
        }

        IPermissionService.AuthenticatedUser user = authResult.user();
        request.setAttribute(AppAuthContext.ATTR_USER, user);

        String needed = requirePermission.value();
        if (!user.permissions().contains(needed)) {
            return reject(request, response, HttpServletResponse.SC_FORBIDDEN);
        }

        return true;
    }

    /**
     * Spring calls {@code afterCompletion} only on interceptors whose {@code preHandle} returned true, so a request
     * this interceptor turns away is recorded and its span closed here.
     */
    private static boolean reject(HttpServletRequest request, HttpServletResponse response, int status) {
        response.setStatus(status);
        finish(request, response, null);
        return false;
    }

    @Override
    public void afterCompletion(
            HttpServletRequest request,
            HttpServletResponse response,
            Object handler,
            Exception ex) {
        finish(request, response, ex);
    }

    private static void finish(HttpServletRequest request, HttpServletResponse response, Exception ex) {
        recordRequestDuration(request, response);
        request.removeAttribute(ATTR_STARTED);
        Object attr = request.getAttribute(ATTR_SPAN);
        request.removeAttribute(ATTR_SPAN);
        if (attr instanceof TraceContext.SpanScope span) {
            if (ex != null || response.getStatus() >= 500) {
                span.recordError(ex);
            }
            span.close();
        }
    }

    /** http.server.request.duration, labelled by route template ("/api/users/{id}"), never by raw path. */
    private static void recordRequestDuration(HttpServletRequest request, HttpServletResponse response) {
        if (!(request.getAttribute(ATTR_STARTED) instanceof Long started)) {
            return;
        }
        Map<String, String> attributes = new HashMap<>();
        attributes.put("http.request.method", request.getMethod());
        attributes.put("http.response.status_code", Integer.toString(response.getStatus()));
        if (request.getAttribute(HandlerMapping.BEST_MATCHING_PATTERN_ATTRIBUTE) instanceof String route) {
            attributes.put("http.route", route);
        }
        Metrics.global().record(
                Metrics.HTTP_SERVER_REQUEST_DURATION, (System.nanoTime() - started) / 1e9, attributes);
    }
}
