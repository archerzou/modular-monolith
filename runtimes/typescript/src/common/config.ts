import { TrustedProxies } from "./web/trusted-proxies.js";
export interface PgConnectionOptions {
  readonly connectionString?: string;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
  readonly sslMode?: PgSslMode;
}

/** `require` encrypts without checking the certificate; `verify-ca` checks the chain; `verify-full` also the host name. */
export type PgSslMode = "disable" | "require" | "verify-ca" | "verify-full";

/** Npgsql (`VerifyFull`) and libpq (`verify-full`) spellings, compared without case, dashes or underscores. */
const SSL_MODES: ReadonlyMap<string, PgSslMode> = new Map([
  ["disable", "disable"],
  ["allow", "disable"],
  ["prefer", "disable"],
  ["require", "require"],
  ["verifyca", "verify-ca"],
  ["verifyfull", "verify-full"],
]);

export function parseSslMode(raw: string): PgSslMode {
  const mode = SSL_MODES.get(raw.trim().toLowerCase().replace(/[-_]/g, ""));
  if (!mode) {
    throw new Error(`Unsupported SSL Mode '${raw}' in the database connection string. Use Disable, Require, VerifyCA or VerifyFull.`);
  }
  return mode;
}

export interface OidcConfig {
  readonly authority: string;
  readonly audience: string;
  readonly metadataAddress?: string;
  readonly requireHttpsMetadata: boolean;
  readonly autoProvisionUsers: boolean;
  readonly identityClaimType: string;
  readonly emailClaimType: string;
  readonly firstNameClaimType: string;
  readonly lastNameClaimType: string;
  readonly fullNameClaimType: string;
}

export interface JwtConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly secretKey: string;
  readonly expirationInMinutes: number;
}

import type { EventBusConfig, EventBusTransport } from "./event-bus/create-event-bus.js";

export interface AppConfig {
  readonly port: number;
  /** Server__Workers: Node processes (cluster workers). One process runs on one core; production runs one per core. */
  readonly workers: number;
  readonly database: PgConnectionOptions;
  readonly applyMigrationsOnStartup: boolean;
  readonly seedDemoData: boolean;
  readonly authMode: "LocalJwt" | "Oidc";
  readonly isOidcMode: boolean;
  readonly oidc: OidcConfig;
  readonly jwt: JwtConfig;
  readonly eventBus: EventBusConfig;
  readonly outbox: {
    readonly maxAttempts: number;
    readonly retryDelaySeconds: number;
    readonly retentionDays: number;
    /** Outbox__Workers: outbox workers per module in one process, before the connection pool guard. */
    readonly workers: number;
  };
  readonly rateLimiting: {
    readonly authPermitLimit: number;
    readonly authWindowSeconds: number;
  };
  /** Gateways whose X-Forwarded-For is believed (ForwardedHeaders__TrustedProxies). */
  readonly trustedProxies: TrustedProxies;
  readonly corsAllowedOrigins: readonly string[];
  readonly otel: {
    readonly serviceName: string;
    readonly otlpEndpoint: string | null;
    /** OTEL_METRIC_EXPORT_INTERVAL in milliseconds (default 60000). */
    readonly metricExportIntervalMs: number;
  };
}

function parseBool(raw: string | undefined, defaultValue: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return defaultValue;
}

function parseIntOrDefault(raw: string | undefined, defaultValue: number): number {
  if (raw === undefined || raw.trim() === "") {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export function parseDatabaseConnection(rawInput: string): PgConnectionOptions {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error("Database connection string is empty.");
  }

  if (trimmed.startsWith("postgres://") || trimmed.startsWith("postgresql://")) {
    return { connectionString: trimmed };
  }

  const kv = new Map<string, string>();
  for (const segment of trimmed.split(";")) {
    const part = segment.trim();
    if (!part) {
      continue;
    }
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim().toLowerCase();
    const val = part.slice(eqIdx + 1).trim();
    kv.set(key, val);
  }

  const host = kv.get("host") ?? kv.get("server") ?? "localhost";
  const portRaw = kv.get("port");
  const port = portRaw ? Number.parseInt(portRaw, 10) : 5432;
  const database = kv.get("database") ?? kv.get("initial catalog") ?? "modular_monolith";
  const user = kv.get("username") ?? kv.get("user id") ?? kv.get("uid") ?? kv.get("user") ?? "modular_monolith";
  const password = kv.get("password") ?? kv.get("pwd") ?? "";
  const sslMode = parseSslMode(kv.get("ssl mode") ?? kv.get("sslmode") ?? "disable");

  return {
    host,
    port: Number.isFinite(port) ? port : 5432,
    database,
    user,
    password,
    sslMode,
  };
}

export function isKnownInsecureJwtSecret(secret: string): boolean {
  const normalized = secret.trim().toLowerCase();
  return (
    normalized.length === 0 ||
    normalized.startsWith("modular-monolith-local-development-jwt-signing-key") ||
    normalized.startsWith("replace-with-") ||
    normalized.includes("change-in-production")
  );
}

function parseTransport(raw: string | undefined): EventBusTransport {
  const value = (raw ?? "InMemory").trim().toLowerCase();
  if (value === "inmemory") return "InMemory";
  if (value === "rabbitmq") return "RabbitMq";
  throw new Error("EventBus__Transport must be InMemory or RabbitMq.");
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawPort = (env["PORT"] ?? env["ASPNETCORE_HTTP_PORTS"] ?? "8080").split(";")[0];
  const port = parseIntOrDefault(rawPort, 8080);

  const rawDb =
    env["DATABASE_URL"] ??
    env["ConnectionStrings__Database"] ??
    "Host=localhost;Port=5432;Database=modular_monolith;Username=modular_monolith;Password=modular_monolith_dev_password";
  const database = parseDatabaseConnection(rawDb);

  const applyMigrationsOnStartup = parseBool(
    env["Database__ApplyMigrationsOnStartup"] ?? env["DATABASE_APPLY_MIGRATIONS"],
    true,
  );

  const rawAuthMode = (env["Authentication__Mode"] ?? env["AUTH_MODE"] ?? "LocalJwt").trim();
  const isOidcMode = rawAuthMode.toLowerCase() === "oidc";
  const authMode: "LocalJwt" | "Oidc" = isOidcMode ? "Oidc" : "LocalJwt";

  const envName = (
    env["ASPNETCORE_ENVIRONMENT"] ??
    env["APP_ENV"] ??
    env["NODE_ENV"] ??
    ""
  )
    .trim()
    .toLowerCase();
  const isDevelopment = envName === "development";

  const seedDemoData = isDevelopment && !isOidcMode && parseBool(
    env["Database__SeedDemoData"] ?? env["DATABASE_SEED_DEMO_DATA"], true,
  );
  if (!["localjwt", "oidc"].includes(rawAuthMode.toLowerCase())) {
    throw new Error("Authentication:Mode must be LocalJwt or Oidc.");
  }
  const oidc: OidcConfig = {
    authority: (env["Authentication__Oidc__Authority"] ?? env["AUTH_OIDC_AUTHORITY"] ?? "").trim(),
    audience: (env["Authentication__Oidc__Audience"] ?? env["AUTH_OIDC_AUDIENCE"] ?? "").trim(),
    metadataAddress: (
      env["Authentication__Oidc__MetadataAddress"] ??
      env["AUTH_OIDC_METADATA_ADDRESS"] ??
      ""
    ).trim(),
    requireHttpsMetadata: parseBool(
      env["Authentication__Oidc__RequireHttpsMetadata"] ?? env["AUTH_OIDC_REQUIRE_HTTPS"],
      true,
    ),
    autoProvisionUsers: parseBool(
      env["Authentication__Oidc__AutoProvisionUsers"] ?? env["AUTH_OIDC_AUTO_PROVISION_USERS"],
      true,
    ),
    identityClaimType: env["Authentication__Oidc__IdentityClaimType"] ?? "sub",
    emailClaimType: env["Authentication__Oidc__EmailClaimType"] ?? "email",
    firstNameClaimType: env["Authentication__Oidc__FirstNameClaimType"] ?? "given_name",
    lastNameClaimType: env["Authentication__Oidc__LastNameClaimType"] ?? "family_name",
    fullNameClaimType: env["Authentication__Oidc__FullNameClaimType"] ?? "name",
  };

  if (isOidcMode && !oidc.audience && oidc.authority) {
    throw new Error("Authentication:Oidc:Audience is required in Oidc mode.");
  }
  const configuredSecret = (env["Jwt__SecretKey"] ?? env["JWT_SECRET_KEY"] ?? "").trim();
  const resolvedSecret =
    configuredSecret.length > 0
      ? configuredSecret
      : isDevelopment
        ? "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!"
        : "";

  const jwt: JwtConfig = {
    issuer: (env["Jwt__Issuer"] ?? env["JWT_ISSUER"] ?? "modular-monolith-api").trim(),
    audience: (env["Jwt__Audience"] ?? env["JWT_AUDIENCE"] ?? "modular-monolith-web").trim(),
    secretKey: resolvedSecret,
    expirationInMinutes: parseIntOrDefault(
      env["Jwt__ExpirationInMinutes"] ?? env["JWT_EXPIRATION_MINUTES"],
      60,
    ),
  };

  if (!isOidcMode) {
    if (Buffer.byteLength(jwt.secretKey, "utf8") < 64) {
      throw new Error(
        "Jwt:SecretKey must be configured and at least 64 bytes long for HS512 when Authentication:Mode is 'LocalJwt'.",
      );
    }
    if (!isDevelopment && isKnownInsecureJwtSecret(jwt.secretKey)) {
      throw new Error(
        "Jwt:SecretKey cannot use a development or placeholder secret outside the Development environment.",
      );
    }
  } else if (!oidc.authority) {
    throw new Error(
      "Authentication:Oidc:Authority must be configured when Authentication:Mode is 'Oidc'.",
    );
  }

  const indexedCors: string[] = [];
  for (let i = 0; i < 10; i += 1) {
    const val = env[`Cors__AllowedOrigins__${i}`];
    if (val && val.trim().length > 0) {
      indexedCors.push(val.trim());
    }
  }
  if (indexedCors.length === 0 && env["CORS_ALLOWED_ORIGINS"]) {
    for (const part of env["CORS_ALLOWED_ORIGINS"].split(",")) {
      if (part.trim()) {
        indexedCors.push(part.trim());
      }
    }
  }
  const corsAllowedOrigins =
    indexedCors.length > 0
      ? indexedCors
      : [
          "http://localhost:3000",
          "http://127.0.0.1:3000",
          "http://localhost:5173",
          "http://127.0.0.1:5173",
        ];

  const rawOtlp =
    (env["OTEL_EXPORTER_OTLP_HTTP_ENDPOINT"] ?? env["OTEL_EXPORTER_OTLP_ENDPOINT"] ?? "").trim();

  return {
    port,
    workers: Math.max(1, parseIntOrDefault(env["Server__Workers"], 1)),
    database,
    applyMigrationsOnStartup,
    seedDemoData,
    authMode,
    isOidcMode,
    oidc,
    jwt,
    eventBus: {
      channelCapacity: Math.max(16, parseIntOrDefault(env["EventBus__ChannelCapacity"], 1024)),
      maxDeliveryAttempts: Math.max(1, parseIntOrDefault(env["EventBus__MaxDeliveryAttempts"], 3)),
      initialRetryDelayMs: Math.max(0, parseIntOrDefault(env["EventBus__InitialRetryDelayMs"], 75)),
      consumerConcurrency: Math.max(1, parseIntOrDefault(env["EventBus__ConsumerConcurrency"], 4)),
      transport: parseTransport(env["EventBus__Transport"]),
      rabbitMq: {
        connectionString: env["EventBus__RabbitMq__ConnectionString"] ?? "amqp://guest:guest@localhost:5672/",
        exchange: env["EventBus__RabbitMq__Exchange"] ?? "integration-events",
      },
    },
    outbox: {
      maxAttempts: Math.max(1, parseIntOrDefault(env["Outbox__MaxAttempts"], 10)),
      retryDelaySeconds: Math.max(0, parseIntOrDefault(env["Outbox__RetryDelaySeconds"], 30)),
      retentionDays: parseIntOrDefault(env["Outbox__RetentionDays"], 7),
      workers: Math.max(1, parseIntOrDefault(env["Outbox__Workers"], 4)),
    },
    rateLimiting: {
      authPermitLimit: Math.max(1, parseIntOrDefault(env["RateLimiting__AuthPermitLimit"], 20)),
      authWindowSeconds: Math.max(1, parseIntOrDefault(env["RateLimiting__AuthWindowSeconds"], 60)),
    },
    trustedProxies: TrustedProxies.parse(env["ForwardedHeaders__TrustedProxies"]),
    corsAllowedOrigins,
    otel: {
      serviceName: (env["OTEL_SERVICE_NAME"] ?? "ModularMonolith.Api").trim(),
      otlpEndpoint: rawOtlp.length > 0 ? rawOtlp : null,
      metricExportIntervalMs: Math.max(100, parseIntOrDefault(env["OTEL_METRIC_EXPORT_INTERVAL"], 60_000)),
    },
  };
}
