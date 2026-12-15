package io.modularmonolith.common;

import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.RabbitMqOptions;
import io.modularmonolith.common.outbox.OutboxOptions;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

public final class AppEnvironmentConfig {
    public record DatabaseConnectionSpec(String jdbcUrl, String username, String password) {
    }

    public static final int MIN_JWT_SECRET_BYTES = 64;
    public static final String DEV_JWT_SECRET_FALLBACK =
            "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!";

    private final DatabaseConnectionSpec database;
    private final boolean applyMigrationsOnStartup;
    private final boolean seedDemoData;
    private final String environment;
    private final String authMode;
    private final String oidcAuthority;
    private final String oidcAudience;
    private final String oidcMetadataAddress;
    private final boolean oidcAutoProvisionUsers;
    private final boolean oidcRequireHttpsMetadata;
    private final String jwtIssuer;
    private final String jwtAudience;
    private final String jwtSecretKey;
    private final int jwtExpirationMinutes;
    private final EventBusOptions eventBusOptions;
    private final String eventBusTransport;
    private final RabbitMqOptions rabbitMqOptions;
    private final OutboxOptions outboxOptions;
    private final int authRateLimitPermits;
    private final int authRateLimitWindowSeconds;
    private final TrustedProxies trustedProxies;
    private final List<String> corsAllowedOrigins;
    private final String otelServiceName;
    private final String otlpHttpTracesUrl;
    private final String otlpReportedEndpoint;
    private final long otelMetricExportIntervalMillis;

    public AppEnvironmentConfig(Map<String, String> env) {
        String dbUrl = firstNonBlank(env, "DATABASE_URL", "APP_TEST_DATABASE_URL", "SPRING_DATASOURCE_URL");
        String adoConn = firstNonBlank(env, "ConnectionStrings__Database", "ConnectionStrings:Database");
        DatabaseConnectionSpec parsedDb = parseDatabaseConnection(dbUrl, adoConn);
        String fallbackUser = firstNonBlank(env, "SPRING_DATASOURCE_USERNAME");
        String fallbackPass = firstNonBlank(env, "SPRING_DATASOURCE_PASSWORD");
        this.database = new DatabaseConnectionSpec(
                parsedDb.jdbcUrl(),
                parsedDb.username() != null ? parsedDb.username() : fallbackUser,
                parsedDb.password() != null ? parsedDb.password() : fallbackPass);

        this.applyMigrationsOnStartup = parseBool(
                firstNonBlank(env, "Database__ApplyMigrationsOnStartup", "DATABASE_APPLY_MIGRATIONS"),
                true);
        this.environment = firstNonBlankOrDefault(
                env, "Production", "ASPNETCORE_ENVIRONMENT", "APP_ENV", "JAVA_ENV");
        this.authMode = firstNonBlankOrDefault(env, "LocalJwt", "Authentication__Mode", "AUTH_MODE");
        this.seedDemoData = isDevelopment() && !isOidcMode() && parseBool(
                firstNonBlank(env, "Database__SeedDemoData", "DATABASE_SEED_DEMO_DATA"), false);
        this.oidcAuthority = firstNonBlankOrDefault(env, "", "Authentication__Oidc__Authority", "AUTH_OIDC_AUTHORITY");
        this.oidcAudience = firstNonBlankOrDefault(env, "", "Authentication__Oidc__Audience", "AUTH_OIDC_AUDIENCE");
        this.oidcMetadataAddress = firstNonBlankOrDefault(
                env, "", "Authentication__Oidc__MetadataAddress", "AUTH_OIDC_METADATA_ADDRESS");
        this.oidcAutoProvisionUsers = parseBool(
                firstNonBlank(env, "Authentication__Oidc__AutoProvisionUsers", "AUTH_OIDC_AUTO_PROVISION_USERS"),
                true);
        this.oidcRequireHttpsMetadata = parseBool(
                firstNonBlank(env, "Authentication__Oidc__RequireHttpsMetadata", "AUTH_OIDC_REQUIRE_HTTPS"),
                true);

        this.jwtIssuer = firstNonBlankOrDefault(env, "modular-monolith-api", "Jwt__Issuer", "JWT_ISSUER");
        this.jwtAudience = firstNonBlankOrDefault(env, "modular-monolith-web", "Jwt__Audience", "JWT_AUDIENCE");
        String configuredSecret = firstNonBlank(env, "Jwt__SecretKey", "JWT_SECRET_KEY");
        if (configuredSecret != null) {
            this.jwtSecretKey = configuredSecret;
        } else if (isDevelopment()) {
            this.jwtSecretKey = DEV_JWT_SECRET_FALLBACK;
        } else {
            this.jwtSecretKey = "";
        }
        this.jwtExpirationMinutes = parseInt(
                firstNonBlank(env, "Jwt__ExpirationInMinutes", "JWT_EXPIRATION_MINUTES"),
                60);

        if (!isOidcMode()) {
            if (jwtSecretKey.isBlank()) {
                throw new IllegalStateException(
                        "Jwt:SecretKey must be explicitly configured outside Development when Authentication:Mode is 'LocalJwt'.");
            }
            if (jwtSecretKey.getBytes(StandardCharsets.UTF_8).length < MIN_JWT_SECRET_BYTES) {
                throw new IllegalStateException(
                        "Jwt:SecretKey must be at least 64 UTF-8 bytes long for HS512 when Authentication:Mode is 'LocalJwt'.");
            }
            if (!isDevelopment() && isPlaceholderSecret(jwtSecretKey)) {
                throw new IllegalStateException(
                        "Jwt:SecretKey cannot use a development or placeholder secret outside Development.");
            }
        }
        if (isOidcMode()) {
            if (oidcAudience.isBlank()) {
                throw new IllegalStateException("Authentication:Oidc:Audience is required in OIDC mode.");
            }
            if (oidcAuthority.isBlank()) {
                throw new IllegalStateException(
                        "Authentication:Oidc:Authority must be configured when Authentication:Mode is 'Oidc'.");
            }
            if (oidcRequireHttpsMetadata && !oidcAuthority.toLowerCase(Locale.ROOT).startsWith("https://")) {
                throw new IllegalStateException(
                        "Authentication:Oidc:Authority must use https:// when RequireHttpsMetadata is enabled.");
            }
        }

        int capacity = parseInt(firstNonBlank(env, "EventBus__ChannelCapacity", "EVENTBUS_CHANNEL_CAPACITY"), 1024);
        int maxAttempts = parseInt(firstNonBlank(env, "EventBus__MaxDeliveryAttempts", "EVENTBUS_MAX_DELIVERY_ATTEMPTS"), 3);
        int retryDelayMs = parseInt(firstNonBlank(env, "EventBus__InitialRetryDelayMs", "EVENTBUS_INITIAL_RETRY_DELAY_MS"), 75);
        this.eventBusOptions = new EventBusOptions(capacity, maxAttempts, retryDelayMs, parseInt(
                firstNonBlank(env, "EventBus__ConsumerConcurrency"), EventBusOptions.DEFAULT_CONSUMER_CONCURRENCY));
        String transport = firstNonBlank(env, "EventBus__Transport");
        if (transport == null || transport.equalsIgnoreCase("InMemory") || transport.equalsIgnoreCase("in-memory")) {
            this.eventBusTransport = "InMemory";
        } else if (transport.equalsIgnoreCase("RabbitMq")) {
            this.eventBusTransport = "RabbitMq";
        } else {
            throw new IllegalStateException(
                    "EventBus:Transport '" + transport + "' is not supported; use InMemory or RabbitMq.");
        }
        this.rabbitMqOptions = new RabbitMqOptions(
                firstNonBlank(env, "EventBus__RabbitMq__ConnectionString"),
                firstNonBlank(env, "EventBus__RabbitMq__Exchange"),
                eventBusOptions.consumerConcurrency());
        int outboxAttempts = parseInt(firstNonBlank(env, "Outbox__MaxAttempts"), 10);
        int outboxDelay = parseInt(firstNonBlank(env, "Outbox__RetryDelaySeconds"), 30);
        if (outboxAttempts < 1 || outboxDelay < 0) {
            throw new IllegalStateException(
                    "Outbox:MaxAttempts must be positive and Outbox:RetryDelaySeconds non-negative.");
        }
        this.outboxOptions = new OutboxOptions(
                outboxAttempts, outboxDelay, parseInt(firstNonBlank(env, "Outbox__RetentionDays"), 7),
                parseInt(firstNonBlank(env, "Outbox__Workers"), OutboxOptions.DEFAULT_WORKERS));
        this.authRateLimitPermits = parseInt(firstNonBlank(env, "RateLimiting__AuthPermitLimit"), 20);
        this.authRateLimitWindowSeconds = parseInt(firstNonBlank(env, "RateLimiting__AuthWindowSeconds"), 60);
        this.trustedProxies = TrustedProxies.parse(firstNonBlank(env, "ForwardedHeaders__TrustedProxies"));
        if (authRateLimitPermits < 1 || authRateLimitWindowSeconds < 1) {
            throw new IllegalStateException(
                    "RateLimiting:AuthPermitLimit and RateLimiting:AuthWindowSeconds must be positive.");
        }

        List<String> origins = new ArrayList<>();
        for (int i = 0; i < 10; i++) {
            String origin = firstNonBlank(env, "Cors__AllowedOrigins__" + i);
            if (origin != null) {
                origins.add(origin);
            }
        }
        if (origins.isEmpty()) {
            origins.add("http://localhost:3000");
            origins.add("http://127.0.0.1:3000");
            origins.add("http://localhost:5173");
            origins.add("http://127.0.0.1:5173");
        }
        this.corsAllowedOrigins = List.copyOf(origins);

        this.otelServiceName = firstNonBlankOrDefault(env, "ModularMonolith.Api", "OTEL_SERVICE_NAME");
        String httpEndpoint = firstNonBlank(env, "OTEL_EXPORTER_OTLP_HTTP_ENDPOINT");
        String genericEndpoint = firstNonBlank(env, "OTEL_EXPORTER_OTLP_ENDPOINT");
        String protocol = firstNonBlankOrDefault(env, "", "OTEL_EXPORTER_OTLP_PROTOCOL");

        String chosenHttpBase = null;
        if (httpEndpoint != null) {
            chosenHttpBase = httpEndpoint;
        } else if (genericEndpoint != null && !"grpc".equalsIgnoreCase(protocol)) {
            chosenHttpBase = genericEndpoint;
        }
        this.otlpHttpTracesUrl = chosenHttpBase != null ? normalizeTracesUrl(chosenHttpBase) : null;
        this.otlpReportedEndpoint = httpEndpoint != null ? httpEndpoint : genericEndpoint;
        long metricInterval = 60_000;
        String rawMetricInterval = firstNonBlank(env, "OTEL_METRIC_EXPORT_INTERVAL");
        if (rawMetricInterval != null) {
            try {
                metricInterval = Long.parseLong(rawMetricInterval.strip());
            } catch (NumberFormatException ignored) {
                metricInterval = 60_000;
            }
        }
        this.otelMetricExportIntervalMillis = Math.max(100, metricInterval);
    }

    public static AppEnvironmentConfig fromSystemEnv() {
        return new AppEnvironmentConfig(System.getenv());
    }

    public static DatabaseConnectionSpec parseDatabaseConnection(
            String databaseUrl,
            String connectionStringDatabase) {
        String raw = (databaseUrl != null && !databaseUrl.isBlank()) ? databaseUrl.trim()
                : (connectionStringDatabase != null && !connectionStringDatabase.isBlank()) ? connectionStringDatabase.trim()
                : "postgres://modular_monolith:modular_monolith_dev_password@localhost:5432/modular_monolith";

        if (raw.startsWith("jdbc:postgresql://")) {
            return new DatabaseConnectionSpec(raw, null, null);
        }

        if (raw.startsWith("postgres://") || raw.startsWith("postgresql://")) {
            String httpNormalized = raw.startsWith("postgres://")
                    ? "http://" + raw.substring("postgres://".length())
                    : "http://" + raw.substring("postgresql://".length());
            URI uri = URI.create(httpNormalized);
            String host = uri.getHost() != null ? uri.getHost() : "localhost";
            int port = uri.getPort() > 0 ? uri.getPort() : 5432;
            String path = uri.getPath() != null && uri.getPath().length() > 1 ? uri.getPath().substring(1) : "modular_monolith";
            String query = uri.getRawQuery();

            String username = null;
            String password = null;
            String userInfo = uri.getRawUserInfo();
            if (userInfo != null && !userInfo.isEmpty()) {
                int colon = userInfo.indexOf(':');
                if (colon >= 0) {
                    username = URLDecoder.decode(userInfo.substring(0, colon), StandardCharsets.UTF_8);
                    password = URLDecoder.decode(userInfo.substring(colon + 1), StandardCharsets.UTF_8);
                } else {
                    username = URLDecoder.decode(userInfo, StandardCharsets.UTF_8);
                }
            }

            String jdbc = "jdbc:postgresql://" + host + ":" + port + "/" + path
                    + (query != null && !query.isBlank() ? "?" + query : "");
            return new DatabaseConnectionSpec(jdbc, username, password);
        }

        Map<String, String> kv = new HashMap<>();
        for (String segment : raw.split(";")) {
            String trimmed = segment.trim();
            if (trimmed.isEmpty()) {
                continue;
            }
            int eq = trimmed.indexOf('=');
            if (eq > 0) {
                String key = trimmed.substring(0, eq).trim().toLowerCase(Locale.ROOT);
                String val = trimmed.substring(eq + 1).trim();
                kv.put(key, val);
            }
        }

        String host = kv.getOrDefault("host", kv.getOrDefault("server", "localhost"));
        String port = kv.getOrDefault("port", "5432");
        String db = kv.getOrDefault("database", "modular_monolith");
        String user = kv.getOrDefault("username", kv.getOrDefault("user id", kv.getOrDefault("userid", kv.get("uid"))));
        String pass = kv.getOrDefault("password", kv.get("pwd"));
        String sslMode = kv.getOrDefault("ssl mode", kv.get("sslmode"));
        String jdbc = "jdbc:postgresql://" + host + ":" + port + "/" + db
                + (sslMode != null && !sslMode.isBlank() ? "?sslmode=" + pgjdbcSslMode(sslMode) : "");
        return new DatabaseConnectionSpec(jdbc, user, pass);
    }

    /** Npgsql's {@code SSL Mode} values ({@code VerifyFull}) in pgjdbc's spelling ({@code verify-full}). */
    private static String pgjdbcSslMode(String npgsqlMode) {
        String mode = npgsqlMode.trim().toLowerCase(Locale.ROOT).replace("-", "");
        String mapped = switch (mode) {
            case "verifyca" -> "verify-ca";
            case "verifyfull" -> "verify-full";
            default -> mode;
        };
        return URLEncoder.encode(mapped, StandardCharsets.UTF_8);
    }

    private static String normalizeTracesUrl(String base) {
        String trimmed = base.trim();
        while (trimmed.endsWith("/")) {
            trimmed = trimmed.substring(0, trimmed.length() - 1);
        }
        if (trimmed.endsWith("/v1/traces")) {
            return trimmed;
        }
        return trimmed + "/v1/traces";
    }

    private static String firstNonBlank(Map<String, String> env, String... keys) {
        for (String key : keys) {
            String v = env.get(key);
            if (v != null && !v.isBlank()) {
                return v.trim();
            }
        }
        return null;
    }

    private static String firstNonBlankOrDefault(Map<String, String> env, String fallback, String... keys) {
        String found = firstNonBlank(env, keys);
        return found != null ? found : fallback;
    }

    private static boolean parseBool(String value, boolean fallback) {
        if (value == null || value.isBlank()) {
            return fallback;
        }
        return "true".equalsIgnoreCase(value) || "1".equals(value);
    }

    private static int parseInt(String value, int fallback) {
        if (value == null || value.isBlank()) {
            return fallback;
        }
        try {
            return Integer.parseInt(value.trim());
        } catch (NumberFormatException ex) {
            return fallback;
        }
    }

    private static boolean isPlaceholderSecret(String value) {
        String lower = value.toLowerCase(Locale.ROOT);
        return lower.contains("modular-monolith-local-development-jwt-signing-key")
                || lower.contains("replace-with-")
                || lower.contains("change-in-production");
    }

    public boolean isDevelopment() {
        return "Development".equalsIgnoreCase(environment);
    }

    public boolean oidcRequireHttpsMetadata() {
        return oidcRequireHttpsMetadata;
    }

    public DatabaseConnectionSpec database() {
        return database;
    }

    public boolean applyMigrationsOnStartup() {
        return applyMigrationsOnStartup;
    }

    public boolean seedDemoData() {
        return seedDemoData;
    }

    public String authMode() {
        return authMode;
    }

    public boolean isOidcMode() {
        return "Oidc".equalsIgnoreCase(authMode);
    }

    public String oidcAuthority() {
        return oidcAuthority;
    }

    public String oidcAudience() {
        return oidcAudience;
    }

    public String oidcMetadataAddress() {
        return oidcMetadataAddress;
    }

    public boolean oidcAutoProvisionUsers() {
        return oidcAutoProvisionUsers;
    }

    public String jwtIssuer() {
        return jwtIssuer;
    }

    public String jwtAudience() {
        return jwtAudience;
    }

    public String jwtSecretKey() {
        return jwtSecretKey;
    }

    public int jwtExpirationMinutes() {
        return jwtExpirationMinutes;
    }

    public EventBusOptions eventBusOptions() {
        return eventBusOptions;
    }

    /** {@code InMemory} or {@code RabbitMq}. */
    public String eventBusTransport() {
        return eventBusTransport;
    }

    public RabbitMqOptions rabbitMqOptions() {
        return rabbitMqOptions;
    }

    /** As configured; the workers actually started are the {@code OutboxOptions} bean, after the pool guard. */
    public OutboxOptions outboxOptions() {
        return outboxOptions;
    }

    public int authRateLimitPermits() {
        return authRateLimitPermits;
    }

    public int authRateLimitWindowSeconds() {
        return authRateLimitWindowSeconds;
    }

    public TrustedProxies trustedProxies() {
        return trustedProxies;
    }

    public List<String> corsAllowedOrigins() {
        return corsAllowedOrigins;
    }

    public String otelServiceName() {
        return otelServiceName;
    }

    /** OTEL_METRIC_EXPORT_INTERVAL in milliseconds (default 60000). */
    public long otelMetricExportIntervalMillis() {
        return otelMetricExportIntervalMillis;
    }

    public String otlpHttpTracesUrl() {
        return otlpHttpTracesUrl;
    }

    public String otlpReportedEndpoint() {
        return otlpReportedEndpoint;
    }
}
