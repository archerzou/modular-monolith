package io.modularmonolith.common.web;

import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.ErrorType;
import io.modularmonolith.common.domain.ValidationDomainError;
import jakarta.servlet.http.HttpServletRequest;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.http.converter.HttpMessageNotReadableException;
import org.springframework.web.HttpMediaTypeNotAcceptableException;
import org.springframework.web.HttpMediaTypeNotSupportedException;
import org.springframework.web.HttpRequestMethodNotSupportedException;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.RestControllerAdvice;
import org.springframework.web.method.annotation.MethodArgumentTypeMismatchException;
import org.springframework.web.servlet.resource.NoResourceFoundException;

@RestControllerAdvice
public final class GlobalRestExceptionHandler {
    private static final Logger LOG = LoggerFactory.getLogger(GlobalRestExceptionHandler.class);

    /** Unreadable bodies and parameters: a 400 with a single Request.InvalidJson error (spec 5.1). */
    @ExceptionHandler({
        HttpMessageNotReadableException.class,
        MissingServletRequestParameterException.class
    })
    public ResponseEntity<Object> handleBadRequest(Exception ex) {
        return invalidJson();
    }

    @ExceptionHandler(MissingFieldDefaults.RequestBodyTooLargeException.class)
    public ResponseEntity<Object> handleBodyTooLarge(MissingFieldDefaults.RequestBodyTooLargeException ex) {
        return requestProblem(413, "https://tools.ietf.org/html/rfc9110#section-15.5.14",
                "Request.TooLarge", ex.getMessage());
    }

    /** A body that is not JSON (for example {@code curl -d} form data). */
    @ExceptionHandler(HttpMediaTypeNotSupportedException.class)
    public ResponseEntity<Object> handleUnsupportedMediaType(HttpMediaTypeNotSupportedException ex) {
        return requestProblem(415, "https://tools.ietf.org/html/rfc9110#section-15.5.16",
                "Request.UnsupportedMediaType", "The request body must be application/json.");
    }

    /** An {@code Accept} header that excludes JSON on an endpoint whose response type is negotiated. */
    @ExceptionHandler(HttpMediaTypeNotAcceptableException.class)
    public ResponseEntity<Object> handleNotAcceptable(HttpMediaTypeNotAcceptableException ex) {
        return requestProblem(406, "https://tools.ietf.org/html/rfc9110#section-15.5.7",
                "Request.NotAcceptable", "The response is only available as application/json.");
    }

    /** A path id that is not a UUID matches no resource (404); a bad query parameter is unreadable input. */
    @ExceptionHandler(MethodArgumentTypeMismatchException.class)
    public ResponseEntity<Object> handleTypeMismatch(MethodArgumentTypeMismatchException ex) {
        if (ex.getParameter().hasParameterAnnotation(PathVariable.class)) {
            return routingProblem(HttpStatus.NOT_FOUND);
        }
        return invalidJson();
    }

    @ExceptionHandler(NoResourceFoundException.class)
    public ResponseEntity<Object> handleNotFound(NoResourceFoundException ex) {
        return routingProblem(HttpStatus.NOT_FOUND);
    }

    @ExceptionHandler(HttpRequestMethodNotSupportedException.class)
    public ResponseEntity<Object> handleMethodNotAllowed(HttpRequestMethodNotSupportedException ex) {
        return routingProblem(HttpStatus.METHOD_NOT_ALLOWED);
    }

    private static ResponseEntity<Object> invalidJson() {
        return ApiResults.problem(new ValidationDomainError(List.of(new DomainError(
                "Request.InvalidJson", "The request body is not valid JSON for this endpoint.", ErrorType.VALIDATION))));
    }

    private static ResponseEntity<Object> requestProblem(int status, String type, String title, String detail) {
        Map<String, Object> problem = new LinkedHashMap<>();
        problem.put("type", type);
        problem.put("title", title);
        problem.put("status", status);
        problem.put("detail", detail);
        return ResponseEntity.status(status).contentType(MediaType.APPLICATION_PROBLEM_JSON).body(problem);
    }

    private static ResponseEntity<Object> routingProblem(HttpStatus status) {
        boolean notAllowed = status == HttpStatus.METHOD_NOT_ALLOWED;
        Map<String, Object> problem = new LinkedHashMap<>();
        problem.put("type", notAllowed
                ? "https://tools.ietf.org/html/rfc9110#section-15.5.6"
                : "https://tools.ietf.org/html/rfc9110#section-15.5.5");
        problem.put("title", notAllowed ? "General.MethodNotAllowed" : "General.NotFound");
        problem.put("status", status.value());
        problem.put("detail", notAllowed
                ? "The HTTP method is not allowed for this resource."
                : "The requested resource was not found.");
        return ResponseEntity.status(status).contentType(MediaType.APPLICATION_PROBLEM_JSON).body(problem);
    }

    @ExceptionHandler(Exception.class)
    public ResponseEntity<Object> handleUnexpected(Exception ex, HttpServletRequest request) {
        LOG.error("Unhandled exception occurred on {} {}", request.getMethod(), request.getRequestURI(), ex);
        Map<String, Object> problem = new LinkedHashMap<>();
        problem.put("type", "https://datatracker.ietf.org/doc/html/rfc9110#section-15.6.1");
        problem.put("title", "Server failure");
        problem.put("status", 500);
        problem.put("detail", "An unexpected error occurred while processing your request.");
        return ResponseEntity.status(500)
                .contentType(MediaType.APPLICATION_PROBLEM_JSON)
                .body(problem);
    }
}
