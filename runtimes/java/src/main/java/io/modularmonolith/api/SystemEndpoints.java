package io.modularmonolith.api;

import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.RegisteredModuleSchema;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.eventbus.DeadLetterItem;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.servlet.mvc.method.annotation.RequestMappingHandlerMapping;

/** Health, readiness, architecture, event-bus dead letters, demo personas and the generated OpenAPI document. */
@RestController
public class SystemEndpoints {
    private static final List<String> REQUIRED_SCHEMAS = List.of("users", "catalog", "inventory", "orders", "shipments");
    private static final List<String> OTEL_SIGNALS = List.of("Traces", "Metrics", "Logs");

    public record HealthCheckEntry(String name, String status, double durationMs, String error) {
    }

    public record HealthReportDto(String status, double totalDurationMs, List<HealthCheckEntry> checks) {
    }

    private final AppEnvironmentConfig config;
    private final JdbcTemplate jdbcTemplate;
    private final List<RegisteredModuleSchema> schemas;
    private final EventBusDiagnostics diagnostics;
    private final RequestMappingHandlerMapping mappings;

    public SystemEndpoints(
            AppEnvironmentConfig config,
            JdbcTemplate jdbcTemplate,
            List<RegisteredModuleSchema> schemas,
            EventBusDiagnostics diagnostics,
            @Qualifier("requestMappingHandlerMapping") RequestMappingHandlerMapping mappings) {
        this.config = config;
        this.jdbcTemplate = jdbcTemplate;
        this.schemas = schemas;
        this.diagnostics = diagnostics;
        this.mappings = mappings;
    }

    @GetMapping("/health")
    public HealthReportDto health() {
        return new HealthReportDto("Healthy", 0.05, List.of());
    }

    @GetMapping("/ready")
    public ResponseEntity<HealthReportDto> ready() {
        long totalStart = System.nanoTime();
        List<HealthCheckEntry> checks = new ArrayList<>(REQUIRED_SCHEMAS.size());
        boolean allHealthy = true;
        for (String schema : REQUIRED_SCHEMAS) {
            long start = System.nanoTime();
            try {
                Boolean exists = jdbcTemplate.queryForObject(
                        "SELECT EXISTS(SELECT 1 FROM information_schema.schemata WHERE schema_name = ?)",
                        Boolean.class,
                        schema);
                double ms = round2((System.nanoTime() - start) / 1_000_000.0);
                if (Boolean.TRUE.equals(exists)) {
                    checks.add(new HealthCheckEntry("schema:" + schema, "Healthy", ms, null));
                } else {
                    allHealthy = false;
                    checks.add(new HealthCheckEntry("schema:" + schema, "Unhealthy", ms, "Schema missing"));
                }
            } catch (RuntimeException ex) {
                allHealthy = false;
                double ms = round2((System.nanoTime() - start) / 1_000_000.0);
                checks.add(new HealthCheckEntry("schema:" + schema, "Unhealthy", ms, ex.getMessage()));
            }
        }
        double totalMs = round2((System.nanoTime() - totalStart) / 1_000_000.0);
        HealthReportDto report = new HealthReportDto(allHealthy ? "Healthy" : "Unhealthy", totalMs, checks);
        return ResponseEntity.status(allHealthy ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE).body(report);
    }

    /**
     * Anonymous: the web console reads the auth mode from here before sign-in, so it carries no endpoints,
     * error text or dead letters.
     */
    @GetMapping("/api/system/architecture")
    public Map<String, Object> architecture() {
        Map<String, Object> auth = new LinkedHashMap<>();
        auth.put("mode", config.authMode());
        auth.put("authorizationModel", "In-App RBAC (permissions resolved by the Users module)");
        auth.put("oidcAuthority", config.isOidcMode() ? config.oidcAuthority() : null);

        String endpoint = config.otlpReportedEndpoint();
        Map<String, Object> otel = new LinkedHashMap<>();
        otel.put("otlpExporterEnabled", endpoint != null && !endpoint.isBlank());
        otel.put("signals", OTEL_SIGNALS);

        Map<String, Object> root = new LinkedHashMap<>();
        root.put("service", "Modular Monolith");
        root.put("runtime", "Java " + Runtime.version().feature() + " (Spring Boot + Virtual Threads)");
        root.put("databaseEngine", "PostgreSQL 18 (Schema-per-Module)");
        root.put("messagingTransport", diagnostics.transportName());
        root.put("authentication", auth);
        root.put("openTelemetry", otel);
        root.put("modules", schemas.stream().sorted(Comparator.comparing(RegisteredModuleSchema::moduleName)).toList());
        root.put("eventBus", diagnostics.snapshot());
        return root;
    }

    @GetMapping("/api/system/event-bus/dead-letters")
    @RequirePermission("system:read")
    public List<DeadLetterItem> deadLetters() {
        return diagnostics.deadLetters();
    }

    @PostMapping("/api/system/event-bus/dead-letters/{id}/replay")
    @RequirePermission("system:manage")
    public ResponseEntity<Void> replay(@PathVariable String id) {
        // An id that is not a GUID cannot name a dead letter, so it is simply not found.
        UUID deadLetterId;
        try {
            deadLetterId = UUID.fromString(id.trim());
        } catch (IllegalArgumentException ex) {
            return ResponseEntity.notFound().build();
        }
        return diagnostics.replayDeadLetter(deadLetterId)
                ? ResponseEntity.noContent().build()
                : ResponseEntity.notFound().build();
    }

    /** Always mapped: an empty list tells the console there is nothing to offer. */
    @GetMapping("/api/system/demo-personas")
    public List<DemoPersonasCatalog.DemoPersona> demoPersonas() {
        return config.seedDemoData() && !config.isOidcMode() ? DemoPersonasCatalog.ALL : List.of();
    }

    /** Generated from the mapped controllers, so it cannot drift from the real routes. */
    @GetMapping("/openapi/v1.json")
    public Map<String, Object> openApi() {
        Map<String, Map<String, Object>> paths = new TreeMap<>();
        mappings.getHandlerMethods().forEach((info, method) -> {
            if (info.getPathPatternsCondition() == null) {
                return;
            }
            for (String path : info.getPathPatternsCondition().getPatternValues()) {
                if (path.startsWith("/error")) {
                    continue;
                }
                info.getMethodsCondition().getMethods().forEach(verb -> {
                    Map<String, Object> operation = new LinkedHashMap<>();
                    operation.put("operationId", method.getBeanType().getSimpleName() + "." + method.getMethod().getName());
                    operation.put("tags", List.of(tagFor(path)));
                    List<Map<String, Object>> parameters = new ArrayList<>();
                    for (String segment : path.split("/")) {
                        if (segment.startsWith("{") && segment.endsWith("}")) {
                            parameters.add(Map.of(
                                    "name", segment.substring(1, segment.length() - 1),
                                    "in", "path",
                                    "required", true,
                                    "schema", Map.of("type", "string")));
                        }
                    }
                    if (!parameters.isEmpty()) {
                        operation.put("parameters", parameters);
                    }
                    operation.put("responses", Map.of("200", Map.of("description", "Success")));
                    paths.computeIfAbsent(path, k -> new TreeMap<>()).put(verb.name().toLowerCase(), operation);
                });
            }
        });
        Map<String, Object> doc = new LinkedHashMap<>();
        doc.put("openapi", "3.0.3");
        doc.put("info", Map.of("title", "Modular Monolith API (Java runtime)", "version", "1.0.0"));
        doc.put("paths", paths);
        return doc;
    }

    private static String tagFor(String path) {
        String[] segments = path.replaceFirst("^/", "").split("/");
        if (segments.length > 1 && segments[0].equals("api") && !segments[1].isEmpty()) {
            return Character.toUpperCase(segments[1].charAt(0)) + segments[1].substring(1);
        }
        return "System";
    }

    private static double round2(double val) {
        return Math.round(val * 100.0) / 100.0;
    }
}
