package common

import (
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds all runtime configuration loaded from environment variables.
type Config struct {
	Port                     string
	DatabaseURL              string
	ApplyMigrationsOnStartup bool
	SeedDemoData             bool

	AuthMode                 string
	OidcAuthority            string
	OidcAudience             string
	OidcMetadataAddress      string
	OidcRequireHttpsMetadata bool
	OidcAutoProvisionUsers   bool

	JwtIssuer              string
	JwtAudience            string
	JwtSecretKey           string
	JwtExpirationInMinutes int

	EventBusChannelCapacity     int
	EventBusMaxDeliveryAttempts int
	EventBusInitialRetryDelayMs int
	// EventBusConsumerConcurrency is how many deliveries of one subscription are handled at the same time.
	EventBusConsumerConcurrency int
	EventBusTransport           string
	RabbitMQURL                 string
	RabbitMQExchange            string

	OutboxMaxAttempts       int
	OutboxRetryDelaySeconds int
	OutboxRetentionDays     int
	// OutboxWorkers is the number of outbox workers per module (see outbox.EffectiveWorkers).
	OutboxWorkers int

	// TrustedProxies lists the proxies (IPs or CIDRs) whose X-Forwarded-For is believed.
	TrustedProxies string

	AuthRateLimitPermits       int
	AuthRateLimitWindowSeconds int

	CorsAllowedOrigins []string

	OtelServiceName  string
	OtelEndpoint     string
	OtelHttpEndpoint string
	OtelProtocol     string
	// OtelMetricExportInterval is OTEL_METRIC_EXPORT_INTERVAL (milliseconds, default 60000).
	OtelMetricExportInterval time.Duration
}

func LoadConfigFromEnv() (Config, error) {
	port := FirstNonEmpty(os.Getenv("PORT"), os.Getenv("ASPNETCORE_HTTP_PORTS"), "8080")
	if idx := strings.Index(port, ";"); idx >= 0 {
		port = port[:idx]
	}

	rawDB := FirstNonEmpty(os.Getenv("DATABASE_URL"), os.Getenv("ConnectionStrings__Database"))
	if rawDB == "" {
		rawDB = "postgres://modular_monolith:modular_monolith_dev_password@localhost:5432/modular_monolith?sslmode=disable"
	}
	dbURL, err := ParseDatabaseURL(rawDB)
	if err != nil {
		return Config{}, err
	}

	authMode := FirstNonEmpty(os.Getenv("Authentication__Mode"), os.Getenv("AUTH_MODE"), "LocalJwt")
	if !strings.EqualFold(authMode, "LocalJwt") && !strings.EqualFold(authMode, "Oidc") {
		return Config{}, fmt.Errorf("Authentication__Mode must be LocalJwt or Oidc")
	}
	envName := FirstNonEmpty(os.Getenv("ASPNETCORE_ENVIRONMENT"), os.Getenv("APP_ENV"), os.Getenv("GO_ENV"))
	isDevelopment := strings.EqualFold(envName, "Development")

	secretKey := FirstNonEmpty(
		os.Getenv("Jwt__SecretKey"),
		os.Getenv("JWT_SECRET_KEY"),
	)
	if secretKey == "" && isDevelopment {
		secretKey = "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
	}
	if strings.EqualFold(authMode, "LocalJwt") {
		if len([]byte(secretKey)) < 64 {
			return Config{}, fmt.Errorf("Jwt__SecretKey must be at least 64 bytes for HS512 when Authentication__Mode is LocalJwt")
		}
		if !isDevelopment && isKnownInsecureJwtSecret(secretKey) {
			return Config{}, fmt.Errorf("Jwt__SecretKey cannot use a development or placeholder secret outside Development")
		}
	}

	oidcAuthority := FirstNonEmpty(os.Getenv("Authentication__Oidc__Authority"), os.Getenv("AUTH_OIDC_AUTHORITY"))
	if strings.EqualFold(authMode, "Oidc") && oidcAuthority == "" {
		return Config{}, fmt.Errorf("Authentication__Oidc__Authority must be configured when Authentication__Mode is Oidc")
	}

	oidcAudience := FirstNonEmpty(os.Getenv("Authentication__Oidc__Audience"), os.Getenv("AUTH_OIDC_AUDIENCE"))
	if strings.EqualFold(authMode, "Oidc") && oidcAudience == "" {
		return Config{}, fmt.Errorf("Authentication__Oidc__Audience must be configured in Oidc mode")
	}
	origins := collectCorsOrigins()

	transport := FirstNonEmpty(os.Getenv("EventBus__Transport"), "InMemory")
	switch {
	case strings.EqualFold(transport, "InMemory"):
		transport = "InMemory"
	case strings.EqualFold(transport, "RabbitMq"):
		transport = "RabbitMq"
	default:
		return Config{}, fmt.Errorf("EventBus__Transport must be InMemory or RabbitMq")
	}

	return Config{
		Port:                     port,
		DatabaseURL:              dbURL,
		ApplyMigrationsOnStartup: parseBoolEnv([]string{"Database__ApplyMigrationsOnStartup", "DATABASE_APPLY_MIGRATIONS"}, true),
		SeedDemoData:             isDevelopment && strings.EqualFold(authMode, "LocalJwt") && parseBoolEnv([]string{"Database__SeedDemoData", "DATABASE_SEED_DEMO_DATA"}, true),

		AuthMode:                 authMode,
		OidcAuthority:            oidcAuthority,
		OidcAudience:             oidcAudience,
		OidcMetadataAddress:      FirstNonEmpty(os.Getenv("Authentication__Oidc__MetadataAddress"), os.Getenv("AUTH_OIDC_METADATA_ADDRESS")),
		OidcRequireHttpsMetadata: parseBoolEnv([]string{"Authentication__Oidc__RequireHttpsMetadata", "AUTH_OIDC_REQUIRE_HTTPS"}, true),
		OidcAutoProvisionUsers:   parseBoolEnv([]string{"Authentication__Oidc__AutoProvisionUsers", "AUTH_OIDC_AUTO_PROVISION_USERS"}, true),

		JwtIssuer:              FirstNonEmpty(os.Getenv("Jwt__Issuer"), os.Getenv("JWT_ISSUER"), "modular-monolith-api"),
		JwtAudience:            FirstNonEmpty(os.Getenv("Jwt__Audience"), os.Getenv("JWT_AUDIENCE"), "modular-monolith-web"),
		JwtSecretKey:           secretKey,
		JwtExpirationInMinutes: parseIntEnv([]string{"Jwt__ExpirationInMinutes", "JWT_EXPIRATION_MINUTES"}, 60),

		EventBusChannelCapacity:     parseIntEnv([]string{"EventBus__ChannelCapacity", "EVENTBUS_CHANNEL_CAPACITY"}, 1024),
		EventBusMaxDeliveryAttempts: parseIntEnv([]string{"EventBus__MaxDeliveryAttempts", "EVENTBUS_MAX_DELIVERY_ATTEMPTS"}, 3),
		EventBusInitialRetryDelayMs: parseIntEnv([]string{"EventBus__InitialRetryDelayMs", "EVENTBUS_INITIAL_RETRY_DELAY_MS"}, 75),
		EventBusConsumerConcurrency: parseIntEnv([]string{"EventBus__ConsumerConcurrency"}, 4),
		EventBusTransport:           transport,
		RabbitMQURL:                 FirstNonEmpty(os.Getenv("EventBus__RabbitMq__ConnectionString"), "amqp://guest:guest@localhost:5672/"),
		RabbitMQExchange:            FirstNonEmpty(os.Getenv("EventBus__RabbitMq__Exchange"), "integration-events"),

		OutboxMaxAttempts:       parseIntEnv([]string{"Outbox__MaxAttempts"}, 10),
		OutboxRetryDelaySeconds: parseIntEnv([]string{"Outbox__RetryDelaySeconds"}, 30),
		OutboxRetentionDays:     parseIntEnv([]string{"Outbox__RetentionDays"}, 7),
		OutboxWorkers:           parseIntEnv([]string{"Outbox__Workers"}, 4),
		TrustedProxies:          os.Getenv("ForwardedHeaders__TrustedProxies"),

		AuthRateLimitPermits:       parseIntEnv([]string{"RateLimiting__AuthPermitLimit"}, 20),
		AuthRateLimitWindowSeconds: parseIntEnv([]string{"RateLimiting__AuthWindowSeconds"}, 60),

		CorsAllowedOrigins: origins,

		OtelServiceName:          FirstNonEmpty(os.Getenv("OTEL_SERVICE_NAME"), "ModularMonolith.Api"),
		OtelEndpoint:             strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT")),
		OtelHttpEndpoint:         strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_HTTP_ENDPOINT")),
		OtelProtocol:             strings.TrimSpace(os.Getenv("OTEL_EXPORTER_OTLP_PROTOCOL")),
		OtelMetricExportInterval: time.Duration(parseIntEnv([]string{"OTEL_METRIC_EXPORT_INTERVAL"}, 60000)) * time.Millisecond,
	}, nil
}

// ParseDatabaseURL accepts either a standard postgres:// URL or an ADO.NET/Npgsql key=value string.
func ParseDatabaseURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("database connection string is empty")
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		return trimmed, nil
	}

	kv := make(map[string]string)
	for _, segment := range strings.Split(trimmed, ";") {
		segment = strings.TrimSpace(segment)
		if segment == "" {
			continue
		}
		eq := strings.IndexByte(segment, '=')
		if eq <= 0 {
			continue
		}
		k := strings.ToLower(strings.TrimSpace(segment[:eq]))
		v := strings.TrimSpace(segment[eq+1:])
		kv[k] = v
	}

	host := firstMapVal(kv, "host", "server", "data source")
	if host == "" {
		host = "localhost"
	}
	port := firstMapVal(kv, "port")
	if port == "" {
		port = "5432"
	}
	database := firstMapVal(kv, "database", "initial catalog")
	if database == "" {
		database = "modular_monolith"
	}
	username := firstMapVal(kv, "username", "user id", "uid", "user")
	password := firstMapVal(kv, "password", "pwd")
	sslMode := strings.ToLower(firstMapVal(kv, "ssl mode", "sslmode"))
	if sslMode == "" {
		sslMode = "disable"
	}

	u := &url.URL{
		Scheme: "postgres",
		Host:   fmt.Sprintf("%s:%s", host, port),
		Path:   "/" + database,
	}
	if username != "" {
		if password != "" {
			u.User = url.UserPassword(username, password)
		} else {
			u.User = url.User(username)
		}
	}
	q := u.Query()
	q.Set("sslmode", sslMode)
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func collectCorsOrigins() []string {
	var out []string
	for i := 0; i < 10; i++ {
		v := strings.TrimSpace(os.Getenv(fmt.Sprintf("Cors__AllowedOrigins__%d", i)))
		if v != "" {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		out = []string{
			"http://localhost:3000",
			"http://127.0.0.1:3000",
			"http://localhost:5173",
			"http://127.0.0.1:5173",
		}
	}
	return out
}

func isKnownInsecureJwtSecret(secret string) bool {
	lower := strings.ToLower(strings.TrimSpace(secret))
	return lower == "" ||
		strings.HasPrefix(lower, "modular-monolith-local-development-jwt-signing-key") ||
		strings.HasPrefix(lower, "replace-with-") ||
		strings.Contains(lower, "change-in-production")
}

// FirstNonEmpty returns the first non-blank value, trimmed.
func FirstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func firstMapVal(m map[string]string, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != "" {
			return v
		}
	}
	return ""
}

func parseBoolEnv(keys []string, fallback bool) bool {
	for _, k := range keys {
		raw := strings.TrimSpace(os.Getenv(k))
		if raw == "" {
			continue
		}
		b, err := strconv.ParseBool(raw)
		if err == nil {
			return b
		}
	}
	return fallback
}

func parseIntEnv(keys []string, fallback int) int {
	for _, k := range keys {
		raw := strings.TrimSpace(os.Getenv(k))
		if raw == "" {
			continue
		}
		n, err := strconv.Atoi(raw)
		if err == nil {
			return n
		}
	}
	return fallback
}
