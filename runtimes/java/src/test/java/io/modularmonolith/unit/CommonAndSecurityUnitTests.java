package io.modularmonolith.unit;

import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.crypto.ECDSASigner;
import com.nimbusds.jose.crypto.MACSigner;
import com.nimbusds.jose.jwk.Curve;
import com.nimbusds.jose.jwk.ECKey;
import com.nimbusds.jose.jwk.JWKSet;
import com.nimbusds.jose.jwk.gen.ECKeyGenerator;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import com.sun.net.httpserver.HttpServer;
import io.modularmonolith.common.AppEnvironmentConfig;
import io.modularmonolith.common.AppException;
import io.modularmonolith.common.Clock;
import io.modularmonolith.common.PagedList;
import io.modularmonolith.common.SqlFilters;
import io.modularmonolith.common.ValidationSupport;
import io.modularmonolith.common.auth.AppAuthContext;
import io.modularmonolith.common.auth.AppJwtCodec;
import io.modularmonolith.common.auth.Argon2idPasswordHasher;
import io.modularmonolith.common.auth.IPermissionService.AuthenticatedUser;
import io.modularmonolith.common.auth.IPermissionService.ExternalIdentityInfo;
import io.modularmonolith.common.auth.IPermissionService.PermissionsResponse;
import io.modularmonolith.common.auth.IPermissionService;
import io.modularmonolith.common.auth.InMemoryCache;
import io.modularmonolith.common.auth.RequestAuthenticator;
import io.modularmonolith.common.auth.RequirePermission;
import io.modularmonolith.common.domain.DomainError;
import io.modularmonolith.common.domain.ErrorType;
import io.modularmonolith.common.domain.Result;
import io.modularmonolith.common.domain.ValidationDomainError;
import io.modularmonolith.common.eventbus.EventBusDiagnostics;
import io.modularmonolith.common.eventbus.EventBusOptions;
import io.modularmonolith.common.eventbus.EventBusSubscriptions;
import io.modularmonolith.common.eventbus.IIntegrationEvent;
import io.modularmonolith.common.eventbus.IIntegrationEventHandler;
import io.modularmonolith.common.eventbus.InMemoryEventBus;
import io.modularmonolith.common.eventbus.SubscriptionDispatcher;
import io.modularmonolith.common.outbox.OutboxActivityTracker;
import io.modularmonolith.common.outbox.OutboxSerializer;
import io.modularmonolith.common.outbox.OutboxWakeupSignal;
import io.modularmonolith.common.telemetry.Metrics;
import io.modularmonolith.common.telemetry.OtlpHttpExporter;
import io.modularmonolith.common.telemetry.TraceContext;
import io.modularmonolith.common.web.ApiResults;
import io.modularmonolith.common.web.AuthAndTraceInterceptor;
import io.modularmonolith.common.web.GlobalRestExceptionHandler;
import io.modularmonolith.modules.users.domain.users.UserRegisteredDomainEvent;
import java.io.IOException;
import java.lang.reflect.Method;
import java.math.BigDecimal;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.regex.Pattern;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpMethod;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.web.bind.MissingServletRequestParameterException;
import org.springframework.web.method.HandlerMethod;
import org.springframework.web.servlet.resource.NoResourceFoundException;
import static org.junit.jupiter.api.Assertions.assertArrayEquals;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class CommonAndSecurityUnitTests {
    private static final String TEST_SECRET =
            "unit-test-secret-key-at-least-64-bytes-long-for-hs512-signing!!!!";

    public record SampleIntegrationEvent(UUID id, Instant occurredOnUtc, String data) implements IIntegrationEvent {
    }

    static class DummyController {
        @RequirePermission("orders:read")
        public void protectedAction() {
        }

        public void publicAction() {
        }
    }

    @Test
    void sqlFiltersKeepFilterTextAndArgumentsInPlaceholderOrder() {
        SqlFilters none = new SqlFilters();
        assertEquals("", none.where());
        assertArrayEquals(new Object[0], none.args());
        assertArrayEquals(new Object[] {25, 50}, none.args(25, 50));

        SqlFilters some = new SqlFilters()
                .and("status = ?", "Active")
                .and("(name ILIKE ? OR sku ILIKE ?)", "%a%", "%a%")
                .and("NOT is_discontinued");
        assertEquals(" WHERE status = ? AND (name ILIKE ? OR sku ILIKE ?) AND NOT is_discontinued", some.where());
        assertArrayEquals(new Object[] {"Active", "%a%", "%a%"}, some.args());
        assertArrayEquals(new Object[] {"Active", "%a%", "%a%", 25, 50}, some.args(25, 50));
    }

    @Test
    void domainErrorResultValidationAndPagedListCoverAllBranches() {
        DomainError failure = DomainError.failure("Err.Fail", "Boom");
        DomainError notFound = DomainError.notFound("Err.Missing", "Missing");
        DomainError problem = DomainError.problem("Err.Bad", "Bad input");
        DomainError conflict = DomainError.conflict("Err.Dup", "Duplicate");

        assertEquals(ErrorType.FAILURE, failure.type());
        assertEquals(0, ErrorType.FAILURE.code());
        assertEquals(1, ErrorType.VALIDATION.code());
        assertEquals(2, ErrorType.PROBLEM.code());
        assertEquals(3, ErrorType.NOT_FOUND.code());
        assertEquals(4, ErrorType.CONFLICT.code());
        assertEquals("Err.Fail: Boom", failure.toString());
        assertEquals(failure, DomainError.failure("Err.Fail", "Boom"));
        assertEquals(failure.hashCode(), DomainError.failure("Err.Fail", "Boom").hashCode());
        assertNotEquals(failure, notFound);
        assertNotEquals(failure, "not-an-error");
        assertNotNull(DomainError.NULL_VALUE);

        Result<String> ok = Result.success("hello");
        assertTrue(ok.isSuccess());
        assertFalse(ok.isFailure());
        assertEquals("hello", ok.value());
        assertEquals("HELLO", ok.match(String::toUpperCase, r -> "FAIL"));

        Result<Void> okVoid = Result.success();
        assertEquals("OK", okVoid.matchVoid(() -> "OK", r -> "FAIL"));

        Result<String> fail = Result.failure(notFound);
        assertTrue(fail.isFailure());
        assertEquals(notFound, fail.error());
        assertThrows(IllegalStateException.class, fail::value);
        assertEquals("FAIL", fail.match(s -> s, r -> "FAIL"));
        assertEquals("FAIL", fail.matchVoid(() -> "OK", r -> "FAIL"));
        assertThrows(IllegalArgumentException.class, () -> Result.failure(DomainError.NONE));

        AppException oex = new AppException("TestCmd", problem);
        assertEquals("TestCmd", oex.requestName());
        assertEquals(problem, oex.error());
        assertTrue(oex.getMessage().contains("TestCmd"));

        PagedList<String> page1 = PagedList.of(List.of("a", "b"), 1, 2, 5);
        assertTrue(page1.hasNextPage());
        assertFalse(page1.hasPreviousPage());
        PagedList<String> page3 = PagedList.of(List.of("e"), 3, 2, 5);
        assertFalse(page3.hasNextPage());
        assertTrue(page3.hasPreviousPage());

        String recipient = Character.toString(0x20BB7).repeat(200);
        assertTrue(ValidationSupport.create().maxCodePoints("RecipientName", recipient, 200).build().isEmpty());
        assertTrue(ValidationSupport.create().maxCodePoints("RecipientName", recipient + "a", 200).build().isPresent());

        Optional<ValidationDomainError> empty = ValidationSupport.create()
                .notBlank("Name", "Alice")
                .notNull("Obj", new Object())
                .notEmptyUuid("Id", UUID.randomUUID())
                .notEmptyCollection("Items", List.of("x"))
                .maxLength("Name", "Alice", 10)
                .minLength("Password", "12345678", 8)
                .exactLength("Currency", "USD", 3)
                .email("Email", "alice@example.com")
                .matches("Slug", "abc-1", Pattern.compile("^[a-z0-9-]+$"), "bad")
                .greaterThanZero("Qty", 5)
                .greaterThanZero("Price", new BigDecimal("12.34"))
                .nonNegative("Stock", 0)
                .maxValue("Qty", 5, 10)
                .between("Range", 5, 1, 10)
                .build();
        assertTrue(empty.isEmpty());

        ValidationDomainError fullErr = ValidationSupport.create()
                .notBlank("Name", "  ")
                .notNull("Obj", null)
                .notEmptyUuid("Id", new UUID(0L, 0L))
                .notEmptyUuid("Id2", null)
                .notEmptyCollection("Items", List.of())
                .notEmptyCollection("Items2", null)
                .maxLength("Name", "abcdef", 3)
                .minLength("Password", "short", 8)
                .exactLength("Currency", "US", 3)
                .email("Email", "not-an-email")
                .matches("Slug", "bad slug!", Pattern.compile("^[a-z0-9-]+$"), "bad slug")
                .greaterThanZero("Qty", 0)
                .greaterThanZero("Price", BigDecimal.ZERO)
                .greaterThanZero("Price2", (BigDecimal) null)
                .nonNegative("Stock", -1)
                .maxValue("Qty", 20, 10)
                .between("Range", 0, 1, 10)
                .addError("Custom.Err", "Custom desc")
                .build()
                .orElseThrow();
        assertEquals(ErrorType.VALIDATION, fullErr.type());
        // One error per field (spec 5.1): the second Name and Qty rules are skipped.
        assertEquals(16, fullErr.errors().size());
        assertTrue(fullErr.errors().stream().anyMatch(e -> e.code().equals("Range.OutOfRange")));
        assertEquals("Name.NotEmpty", fullErr.errors().get(0).code());
        assertTrue(fullErr.errors().stream().anyMatch(e -> e.code().equals("Qty.GreaterThan")));
        assertTrue(fullErr.errors().stream().noneMatch(e -> e.code().equals("Qty.LessThanOrEqual")));

        ResponseEntity<Object> valResp = ApiResults.problem(fullErr);
        assertEquals(HttpStatus.BAD_REQUEST, valResp.getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, ApiResults.problem(notFound).getStatusCode());
        assertEquals(HttpStatus.CONFLICT, ApiResults.problem(conflict).getStatusCode());
        assertEquals(HttpStatus.INTERNAL_SERVER_ERROR, ApiResults.problem(failure).getStatusCode());
        assertEquals(HttpStatus.BAD_REQUEST, ApiResults.problem(problem).getStatusCode());
        assertThrows(IllegalArgumentException.class, () -> ApiResults.problem(Result.success("x")));
        assertEquals(HttpStatus.CREATED, ApiResults.created("/api/x", Map.of("id", 1)).getStatusCode());
        assertEquals(HttpStatus.NO_CONTENT, ApiResults.noContent(Result.success()).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND, ApiResults.noContent(Result.failure(notFound)).getStatusCode());
    }

    @Test
    void environmentConfigParsesAllDatabaseAuthCorsAndOtelVariants() {
        Map<String, String> env = new LinkedHashMap<>();
        env.put("DATABASE_URL", "postgresql://user%40org:p%40ss@db.local:5433/modular_monolith_prod?sslmode=disable");
        env.put("Database__ApplyMigrationsOnStartup", "false");
        env.put("Database__SeedDemoData", "0");
        env.put("Jwt__SecretKey", TEST_SECRET);
        env.put("Jwt__Issuer", "custom-iss");
        env.put("Jwt__Audience", "custom-aud");
        env.put("Jwt__ExpirationInMinutes", "120");
        env.put("EventBus__ChannelCapacity", "not-an-int");
        env.put("EventBus__MaxDeliveryAttempts", "5");
        env.put("EventBus__InitialRetryDelayMs", "25");
        env.put("Cors__AllowedOrigins__0", "https://app.example.com");
        env.put("OTEL_SERVICE_NAME", "ModularMonolith.Test");
        env.put("OTEL_EXPORTER_OTLP_HTTP_ENDPOINT", "http://localhost:4318/");

        AppEnvironmentConfig cfg = new AppEnvironmentConfig(env);
        assertEquals("jdbc:postgresql://db.local:5433/modular_monolith_prod?sslmode=disable", cfg.database().jdbcUrl());
        assertEquals("user@org", cfg.database().username());
        assertEquals("p@ss", cfg.database().password());
        assertFalse(cfg.applyMigrationsOnStartup());
        assertFalse(cfg.seedDemoData());
        assertEquals("LocalJwt", cfg.authMode());
        assertFalse(cfg.isOidcMode());
        assertEquals("custom-iss", cfg.jwtIssuer());
        assertEquals("custom-aud", cfg.jwtAudience());
        assertEquals(TEST_SECRET, cfg.jwtSecretKey());
        assertEquals(120, cfg.jwtExpirationMinutes());
        assertEquals(1024, cfg.eventBusOptions().channelCapacity());
        assertEquals(5, cfg.eventBusOptions().maxDeliveryAttempts());
        assertEquals(25, cfg.eventBusOptions().initialRetryDelayMs());
        assertEquals(List.of("https://app.example.com"), cfg.corsAllowedOrigins());
        assertEquals("ModularMonolith.Test", cfg.otelServiceName());
        assertEquals("http://localhost:4318/v1/traces", cfg.otlpHttpTracesUrl());
        assertEquals("http://localhost:4318/", cfg.otlpReportedEndpoint());

        AppEnvironmentConfig jdbcCfg = new AppEnvironmentConfig(Map.of(
                "Jwt__SecretKey", TEST_SECRET,
                "SPRING_DATASOURCE_URL", "jdbc:postgresql://pg:5432/testdb",
                "SPRING_DATASOURCE_USERNAME", "pguser",
                "SPRING_DATASOURCE_PASSWORD", "pgpass",
                "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4318/v1/traces"));
        assertEquals("jdbc:postgresql://pg:5432/testdb", jdbcCfg.database().jdbcUrl());
        assertEquals("pguser", jdbcCfg.database().username());
        assertEquals("pgpass", jdbcCfg.database().password());
        assertEquals("http://collector:4318/v1/traces", jdbcCfg.otlpHttpTracesUrl());

        AppEnvironmentConfig grpcOtelCfg = new AppEnvironmentConfig(Map.of(
                "Jwt__SecretKey", TEST_SECRET,
                "OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector:4317",
                "OTEL_EXPORTER_OTLP_PROTOCOL", "grpc"));
        assertNull(grpcOtelCfg.otlpHttpTracesUrl());
        assertEquals("http://collector:4317", grpcOtelCfg.otlpReportedEndpoint());

        AppEnvironmentConfig.DatabaseConnectionSpec userOnly =
                AppEnvironmentConfig.parseDatabaseConnection("postgres://onlyuser@pg.internal/mydb", null);
        assertEquals("jdbc:postgresql://pg.internal:5432/mydb", userOnly.jdbcUrl());
        assertEquals("onlyuser", userOnly.username());
        assertNull(userOnly.password());

        AppEnvironmentConfig.DatabaseConnectionSpec adoAlt =
                AppEnvironmentConfig.parseDatabaseConnection(null, "Server=s1;Port=5439;Database=d1;User ID=u1;Pwd=p1;;");
        assertEquals("jdbc:postgresql://s1:5439/d1", adoAlt.jdbcUrl());
        assertEquals("u1", adoAlt.username());
        assertEquals("p1", adoAlt.password());

        AppEnvironmentConfig.DatabaseConnectionSpec fallback =
                AppEnvironmentConfig.parseDatabaseConnection(null, " ");
        assertEquals("jdbc:postgresql://localhost:5432/modular_monolith", fallback.jdbcUrl());
        assertEquals("jdbc:postgresql://db:5432/d1?sslmode=verify-full", AppEnvironmentConfig.parseDatabaseConnection(
                null, "Host=db;Database=d1;SSL Mode=VerifyFull").jdbcUrl());
        assertEquals("jdbc:postgresql://db:5432/d1?sslmode=verify-ca", AppEnvironmentConfig.parseDatabaseConnection(
                null, "Host=db;Database=d1;SslMode=verify-ca").jdbcUrl());
        assertEquals("jdbc:postgresql://db:5432/d1?sslmode=require", AppEnvironmentConfig.parseDatabaseConnection(
                null, "Host=db;Database=d1;SSL Mode=Require").jdbcUrl());

        AppEnvironmentConfig oidcCfg = new AppEnvironmentConfig(Map.of(
                "AUTH_MODE", "Oidc",
                "ASPNETCORE_ENVIRONMENT", "Development",
                "DATABASE_SEED_DEMO_DATA", "true",
                "AUTH_OIDC_AUTHORITY", "https://idp.example.com",
                "AUTH_OIDC_AUDIENCE", "modular-monolith-api",
                "AUTH_OIDC_AUTO_PROVISION_USERS", "1"));
        assertTrue(oidcCfg.isOidcMode());
        assertFalse(oidcCfg.seedDemoData());
        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of()));
        assertEquals("https://idp.example.com", oidcCfg.oidcAuthority());
        assertEquals("modular-monolith-api", oidcCfg.oidcAudience());
        assertTrue(oidcCfg.oidcAutoProvisionUsers());
        assertTrue(oidcCfg.oidcRequireHttpsMetadata());

        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of("Jwt__SecretKey", "too-short")));
        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of("AUTH_MODE", "Oidc")));
        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of(
                "AUTH_MODE", "Oidc",
                "AUTH_OIDC_AUTHORITY", "http://insecure.idp.local")));
        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of(
                "ASPNETCORE_ENVIRONMENT", "Production")));
        assertThrows(IllegalStateException.class, () -> new AppEnvironmentConfig(Map.of(
                "ASPNETCORE_ENVIRONMENT", "Production",
                "Jwt__SecretKey", AppEnvironmentConfig.DEV_JWT_SECRET_FALLBACK)));
    }

    @Test
    void jwtCodecAndAuthenticatorCoverLocalAndOidcFlows() throws Exception {
        AppEnvironmentConfig localCfg = new AppEnvironmentConfig(Map.of(
                "Jwt__SecretKey", TEST_SECRET,
                "Jwt__Issuer", "modular-monolith-api",
                "Jwt__Audience", "modular-monolith-web"));
        AppJwtCodec localCodec = new AppJwtCodec(localCfg);

        assertTrue(localCodec.verifyToken("not-a-jwt").isEmpty());

        byte[] wrongSecret = "another-secret-key-that-is-at-least-64-bytes-long-for-hs512-test!"
                .getBytes(StandardCharsets.UTF_8);
        String wrongSigJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), wrongSecret, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(wrongSigJwt).isEmpty());

        byte[] secretBytes = TEST_SECRET.getBytes(StandardCharsets.UTF_8);
        String wrongAlgJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS256);
        assertTrue(localCodec.verifyToken(wrongAlgJwt).isEmpty());

        String expiredJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().minusSeconds(120)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(expiredJwt).isEmpty());

        String futureNbfJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .notBeforeTime(Date.from(Instant.now().plusSeconds(120)))
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(futureNbfJwt).isEmpty());

        String wrongIssuerJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("other-issuer")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(wrongIssuerJwt).isEmpty());

        String wrongAudJwt = signCustom(new JWTClaimsSet.Builder()
                .subject(UUID.randomUUID().toString())
                .issuer("modular-monolith-api")
                .audience("other-aud")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(wrongAudJwt).isEmpty());

        String noSubjectJwt = signCustom(new JWTClaimsSet.Builder()
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        assertTrue(localCodec.verifyToken(noSubjectJwt).isEmpty());

        String msRoleJwt = signCustom(new JWTClaimsSet.Builder()
                .claim("oid", "entra-oid-1")
                .claim("upn", "entra@corp.io")
                .claim("http://schemas.microsoft.com/ws/2008/06/identity/claims/role", "Admin")
                .issuer("modular-monolith-api")
                .audience("modular-monolith-web")
                .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                .build(), secretBytes, JWSAlgorithm.HS512);
        AppJwtCodec.VerifiedClaims msClaims = localCodec.verifyToken(msRoleJwt).orElseThrow();
        assertEquals("entra-oid-1", msClaims.identityId());
        assertEquals("entra@corp.io", msClaims.email());
        assertTrue(msClaims.roles().contains("Admin"));

        // Real asymmetric OIDC Discovery + JWKS verification against local HttpServer
        ECKey oidcSigningKey = new ECKeyGenerator(Curve.P_256).keyID("modular-monolith-test-ec-1").generate();
        ECKey rogueKey = new ECKeyGenerator(Curve.P_256).keyID("modular-monolith-test-ec-1").generate();
        String jwksJson = new JWKSet(oidcSigningKey.toPublicJWK()).toString();

        HttpServer oidcServer = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        String authority = "http://127.0.0.1:" + oidcServer.getAddress().getPort();
        String discoveryJson = "{\"issuer\":\"" + authority + "\",\"jwks_uri\":\"" + authority + "/.well-known/jwks.json\"}";
        oidcServer.createContext("/.well-known/openid-configuration", exchange -> {
            byte[] body = discoveryJson.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        oidcServer.createContext("/.well-known/jwks.json", exchange -> {
            byte[] body = jwksJson.getBytes(StandardCharsets.UTF_8);
            exchange.getResponseHeaders().add("Content-Type", "application/json");
            exchange.sendResponseHeaders(200, body.length);
            exchange.getResponseBody().write(body);
            exchange.close();
        });
        oidcServer.start();
        try {
            AppEnvironmentConfig oidcCfg = new AppEnvironmentConfig(Map.of(
                    "AUTH_MODE", "Oidc",
                    "AUTH_OIDC_AUTHORITY", authority,
                    "AUTH_OIDC_AUDIENCE", "modular-monolith-aud",
                    "AUTH_OIDC_REQUIRE_HTTPS", "false"));
            AppJwtCodec oidcCodec = new AppJwtCodec(oidcCfg);

            // Forged symmetric HS512/HS256 tokens MUST be rejected in OIDC mode
            String forgedHs512 = signCustom(new JWTClaimsSet.Builder()
                    .subject("forged-sub")
                    .issuer(authority)
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), secretBytes, JWSAlgorithm.HS512);
            assertTrue(oidcCodec.verifyToken(forgedHs512).isEmpty());

            // Token signed with an untrusted EC key MUST be rejected
            String rogueEcJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("rogue-sub")
                    .issuer(authority)
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), rogueKey);
            assertTrue(oidcCodec.verifyToken(rogueEcJwt).isEmpty());

            // Wrong audience signed with trusted key MUST be rejected
            String badAudOidcJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("bad-aud-sub")
                    .issuer(authority)
                    .audience("other-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);
            assertTrue(oidcCodec.verifyToken(badAudOidcJwt).isEmpty());

            String oidcFullNameJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("oidc-sub-1")
                    .issuer(authority)
                    .claim("email", "jane.doe@corp.io")
                    .claim("name", "Jane Doe")
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);

            String oidcSingleNameJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("oidc-sub-2")
                    .issuer(authority)
                    .claim("preferred_username", "solo@corp.io")
                    .claim("name", "Madonna")
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);

            String oidcNoNameJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("oidc-sub-3")
                    .issuer(authority)
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);

            String oidcGivenOnlyJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("oidc-sub-4")
                    .issuer(authority)
                    .claim("email", "givenonly@corp.io")
                    .claim("given_name", "Aria")
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);

            InMemoryCache cache = new InMemoryCache();
            List<ExternalIdentityInfo> provisioned = new CopyOnWriteArrayList<>();
            IPermissionService mockPerms = new IPermissionService() {
                @Override
                public Result<PermissionsResponse> getUserPermissions(String identityId) {
                    return Result.failure(DomainError.notFound("Users.Missing", "Not found"));
                }

                @Override
                public Result<PermissionsResponse> getOrProvisionExternalUser(ExternalIdentityInfo info) {
                    provisioned.add(info);
                    if ("no-at-sign".equals(info.email())) {
                        return Result.failure(DomainError.problem("Users.Fail", "Provision failed"));
                    }
                    return Result.success(new PermissionsResponse(UUID.randomUUID(), Set.of("users:read", "orders:read")));
                }
            };

            RequestAuthenticator oidcAuth = new RequestAuthenticator(oidcCfg, oidcCodec, cache, () -> mockPerms);
            assertEquals(RequestAuthenticator.Status.UNAUTHORIZED, oidcAuth.authenticate(null).status());
            assertEquals(RequestAuthenticator.Status.UNAUTHORIZED, oidcAuth.authenticate("Basic abc").status());
            assertEquals(RequestAuthenticator.Status.UNAUTHORIZED, oidcAuth.authenticate("Bearer   ").status());
            assertEquals(RequestAuthenticator.Status.UNAUTHORIZED, oidcAuth.authenticate("Bearer invalid").status());

            RequestAuthenticator.AuthResult r1 = oidcAuth.authenticate("Bearer " + oidcFullNameJwt);
            assertEquals(RequestAuthenticator.Status.AUTHORIZED, r1.status());
            assertEquals("Jane", provisioned.get(0).firstName());
            assertEquals("Doe", provisioned.get(0).lastName());
            // Cache hit on second call
            assertEquals(RequestAuthenticator.Status.AUTHORIZED, oidcAuth.authenticate("Bearer " + oidcFullNameJwt).status());
            assertEquals(1, provisioned.size());

            assertEquals(RequestAuthenticator.Status.AUTHORIZED, oidcAuth.authenticate("Bearer " + oidcSingleNameJwt).status());
            assertEquals("Madonna", provisioned.get(1).firstName());
            assertEquals("User", provisioned.get(1).lastName());

            assertEquals(RequestAuthenticator.Status.AUTHORIZED, oidcAuth.authenticate("Bearer " + oidcNoNameJwt).status());
            assertTrue(provisioned.get(2).identityId().matches("oidc:[0-9a-f]{64}"));
            String fallbackLocalPart = provisioned.get(2).identityId().substring("oidc:".length());
            assertEquals(fallbackLocalPart + "@external.idp.local", provisioned.get(2).email());
            assertEquals(fallbackLocalPart, provisioned.get(2).firstName());

            assertEquals(RequestAuthenticator.Status.AUTHORIZED, oidcAuth.authenticate("Bearer " + oidcGivenOnlyJwt).status());
            assertEquals("Aria", provisioned.get(3).firstName());
            assertEquals("User", provisioned.get(3).lastName());

            String oidcFailJwt = signEc(new JWTClaimsSet.Builder()
                    .subject("oidc-sub-fail")
                    .issuer(authority)
                    .claim("email", "no-at-sign")
                    .audience("modular-monolith-aud")
                    .expirationTime(Date.from(Instant.now().plusSeconds(300)))
                    .build(), oidcSigningKey);
            assertEquals(RequestAuthenticator.Status.UNAUTHORIZED, oidcAuth.authenticate("Bearer " + oidcFailJwt).status());
        } finally {
            oidcServer.stop(0);
        }
    }

    @Test
    void cacheHasherSerializerSignalsAndTraceExporterWorkEndToEnd() throws Exception {
        InMemoryCache cache = new InMemoryCache();
        assertTrue(cache.get("missing", String.class).isEmpty());
        cache.set("k1", "value1", Duration.ofMinutes(1));
        assertEquals(Optional.of("value1"), cache.get("k1", String.class));
        assertTrue(cache.get("k1", Integer.class).isEmpty());
        cache.remove("k1");
        assertTrue(cache.get("k1", String.class).isEmpty());
        cache.set("expired", "old", Duration.ofNanos(-10));
        assertTrue(cache.get("expired", String.class).isEmpty());

        Argon2idPasswordHasher hasher = new Argon2idPasswordHasher();
        String hashed = hasher.hash("SuperSecret!99");
        assertTrue(hashed.startsWith("$argon2id$v=19$m=19456,t=2,p=1$"));
        assertTrue(hasher.verify("SuperSecret!99", hashed));
        hasher.verifyDummy("SuperSecret!99");
        assertFalse(hasher.verify(null, hashed));
        assertFalse(hasher.verify("SuperSecret!99", null));
        assertFalse(hasher.verify("SuperSecret!99", "no-dash-format-invalid-parts-here"));
        assertFalse(hasher.verify("SuperSecret!99", "ZZZZ-1234"));
        assertFalse(hasher.verify("SuperSecret!99", "$argon2id$v=99$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"));
        assertFalse(hasher.verify("SuperSecret!99", "$argon2id$bad"));
        assertFalse(hasher.verify("SuperSecret!99", "$argon2id$v=19$m=1,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"));

        OutboxSerializer serializer = new OutboxSerializer();
        serializer.registerDomainEvent(UserRegisteredDomainEvent.class);
        UserRegisteredDomainEvent ev = new UserRegisteredDomainEvent(UUID.randomUUID(), Instant.parse("2026-12-03T10:00:00Z"));
        String json = serializer.serialize(ev);
        assertEquals(ev, serializer.deserializeDomainEvent("UserRegisteredDomainEvent.v1", json));
        var payload = (tools.jackson.databind.node.ObjectNode) serializer.objectMapper().readTree(json);
        payload.remove("id");
        payload.remove("occurredOnUtc");
        assertEquals("UserRegisteredDomainEvent.v1", OutboxSerializer.wireName(UserRegisteredDomainEvent.class));
        assertEquals(ev, serializer.deserializeDomainEvent(
                "UserRegisteredDomainEvent.v1", payload.toString(), ev.id(), ev.occurredOnUtc()));
        // Only the versioned wire name is accepted.
        for (String alias : List.of("Users.UserRegisteredDomainEvent", UserRegisteredDomainEvent.class.getName())) {
            assertThrows(IllegalStateException.class, () -> serializer.deserializeDomainEvent(alias, payload.toString()));
        }
        assertThrows(IllegalStateException.class, () -> serializer.deserializeDomainEvent("UnknownEvent", "{}"));
        assertThrows(IllegalStateException.class, () -> serializer.deserializeDomainEvent("UserRegisteredDomainEvent.v1", "not-json"));

        OutboxWakeupSignal signal = new OutboxWakeupSignal();
        signal.pulse();
        signal.waitForSignalOrTimeout(Duration.ofMillis(50));
        signal.waitForSignalOrTimeout(Duration.ofMillis(5));

        OutboxActivityTracker tracker = new OutboxActivityTracker();
        assertFalse(tracker.isBusy());
        tracker.enterBatch();
        assertTrue(tracker.isBusy());
        tracker.exitBatch();
        assertFalse(tracker.isBusy());
        assertNotNull(Clock.system().utcNow());

        // TraceContext parsing edge cases
        assertNull(TraceContext.tryParse(null));
        assertNull(TraceContext.tryParse("  "));
        assertNull(TraceContext.tryParse("00-short"));
        assertNull(TraceContext.tryParse("00-00000000000000000000000000000000-00f067aa0ba902b7-01"));
        assertNull(TraceContext.tryParse("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01"));
        assertNull(TraceContext.tryParse("00-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-00f067aa0ba902b7-01"));
        assertNull(TraceContext.tryParse("00-4bf92f3577b34da6a3ce929d0e0e4736-zzzzzzzzzzzzzzzz-01"));
        assertNotNull(TraceContext.parseOrNew("invalid"));
        assertNotNull(TraceContext.parseOrNew("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"));
        assertNull(TraceContext.current());
        assertNull(TraceContext.currentTraceParent());

        // OtlpHttpExporter against local JDK HttpServer
        AtomicReference<String> receivedBody = new AtomicReference<>();
        CountDownLatch latch = new CountDownLatch(1);
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/v1/traces", exchange -> {
            byte[] bytes = exchange.getRequestBody().readAllBytes();
            receivedBody.set(new String(bytes, StandardCharsets.UTF_8));
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
            latch.countDown();
        });
        server.start();
        try {
            String url = "http://127.0.0.1:" + server.getAddress().getPort() + "/v1/traces";
            try (OtlpHttpExporter noop = new OtlpHttpExporter("ModularMonolith.Noop", null, serializer.objectMapper())) {
                noop.start();
                noop.export(new TraceContext.RecordedSpan("a", "b", "", "s", TraceContext.SpanKind.INTERNAL, 1, 2, false, null, Map.of()));
            }
            try (OtlpHttpExporter exporter = new OtlpHttpExporter("ModularMonolith.Unit", url, serializer.objectMapper())) {
                exporter.start();
                exporter.start(); // idempotent
                TraceContext.setGlobalExporter(exporter);
                try (TraceContext.SpanScope root = TraceContext.startSpan(
                        "root.span", TraceContext.SpanKind.SERVER, null, Map.of("k", "v"))) {
                    assertNotNull(root.context());
                    assertNotNull(TraceContext.current());
                    try (TraceContext.SpanScope child = TraceContext.startSpan(
                            "child.span", TraceContext.SpanKind.CLIENT, null, null)) {
                        child.recordError(new RuntimeException("boom"));
                    }
                }
                assertTrue(latch.await(5, TimeUnit.SECONDS));
                String body = receivedBody.get();
                assertNotNull(body);
                assertTrue(body.contains("ModularMonolith.Unit"));
                assertTrue(body.contains("child.span"));
            } finally {
                TraceContext.setGlobalExporter(null);
            }
        } finally {
            server.stop(0);
        }
    }

    @Test
    void withoutACollectorSpansAndMetricsAreNotRecordedButTheTraceContextStillFlows() throws Exception {
        OutboxSerializer serializer = new OutboxSerializer();
        Metrics registry = new Metrics();
        assertTrue(registry.isRecording());
        try (OtlpHttpExporter unset = new OtlpHttpExporter("ModularMonolith.Unset", " ", serializer.objectMapper(), registry, 100)) {
            unset.start();
            assertFalse(unset.isRecording());
            assertFalse(registry.isRecording());
            registry.add(Metrics.OUTBOX_DISPATCHED, 1, Map.of("context", "orders"));
            registry.record(Metrics.HTTP_SERVER_REQUEST_DURATION, 0.005, Map.of());
            assertTrue(registry.collect(1).isEmpty());
        }

        RequestAuthenticator authenticator = mock(RequestAuthenticator.class);
        AuthAndTraceInterceptor interceptor = new AuthAndTraceInterceptor(authenticator);
        List<TraceContext.RecordedSpan> exported = new CopyOnWriteArrayList<>();
        boolean metricsWereRecording = Metrics.global().isRecording();
        try {
            TraceContext.setGlobalExporter(null);
            Metrics.global().setRecording(false);
            assertFalse(TraceContext.isRecording());
            String incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
            MockHttpServletRequest quietReq = new MockHttpServletRequest("GET", "/health");
            quietReq.addHeader("traceparent", incoming);
            MockHttpServletResponse quietRes = new MockHttpServletResponse();
            assertTrue(interceptor.preHandle(quietReq, quietRes, new Object()));
            assertTrue(quietRes.getHeader("traceparent").contains("4bf92f3577b34da6a3ce929d0e0e4736"));
            assertTrue(TraceContext.currentTraceParent().contains("4bf92f3577b34da6a3ce929d0e0e4736"));
            interceptor.afterCompletion(quietReq, quietRes, new Object(), null);
            assertNull(TraceContext.current());

            TraceContext.setGlobalExporter(exported::add);
            Metrics.global().setRecording(true);
            assertTrue(TraceContext.isRecording());
            MockHttpServletRequest tracedReq = new MockHttpServletRequest("GET", "/health");
            MockHttpServletResponse tracedRes = new MockHttpServletResponse();
            assertTrue(interceptor.preHandle(tracedReq, tracedRes, new Object()));
            interceptor.afterCompletion(tracedReq, tracedRes, new Object(), null);
            assertEquals(1, exported.size());
            assertEquals("GET /health", exported.get(0).name());
            assertEquals("/health", exported.get(0).attributes().get("url.path"));
            assertTrue(exported.get(0).endTimeUnixNano() > exported.get(0).startTimeUnixNano());

            // A request the interceptor turns away still ends its span (Spring skips afterCompletion for it).
            when(authenticator.authenticate(null)).thenReturn(RequestAuthenticator.AuthResult.unauthorized());
            HandlerMethod guarded = new HandlerMethod(
                    new DummyController(), DummyController.class.getMethod("protectedAction"));
            MockHttpServletRequest rejectedReq = new MockHttpServletRequest("GET", "/api/users/me");
            MockHttpServletResponse rejectedRes = new MockHttpServletResponse();
            assertFalse(interceptor.preHandle(rejectedReq, rejectedRes, guarded));
            assertEquals(401, rejectedRes.getStatus());
            assertEquals(2, exported.size());
            assertNull(TraceContext.current());
            interceptor.afterCompletion(rejectedReq, rejectedRes, guarded, null);
            assertEquals(2, exported.size());
        } finally {
            TraceContext.setGlobalExporter(null);
            Metrics.global().setRecording(metricsWereRecording);
        }
    }

    @Test
    void passwordHasherStopsItsHashingThreadsWhenClosed() {
        Argon2idPasswordHasher hasher = new Argon2idPasswordHasher();
        String hashed = hasher.hash("SuperSecret!99");
        assertTrue(hasher.verify("SuperSecret!99", hashed));
        hasher.close();
        assertThrows(java.util.concurrent.RejectedExecutionException.class, () -> hasher.hash("SuperSecret!99"));
    }

    @Test
    void otlpExporterSendsMetricsAndTraceCorrelatedLogs() throws Exception {
        OutboxSerializer serializer = new OutboxSerializer();
        List<String[]> received = new CopyOnWriteArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            received.add(new String[] {
                exchange.getRequestURI().getPath(),
                new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8)});
            exchange.sendResponseHeaders(200, -1);
            exchange.close();
        });
        server.start();

        Metrics registry = new Metrics();
        assertTrue(registry.collect(1).isEmpty());
        registry.add(Metrics.OUTBOX_DISPATCHED, 2, Map.of("context", "orders"));
        registry.add(Metrics.OUTBOX_DISPATCHED, 1, Map.of("context", "orders"));
        registry.add(Metrics.EVENT_BUS_PUBLISHED, 1, Map.of("topic", "t"));
        registry.add(Metrics.EVENT_BUS_DELIVERED, 1, Map.of());
        registry.record(Metrics.HTTP_SERVER_REQUEST_DURATION, 0.005, Map.of("http.route", "/api/users/me"));
        registry.record(Metrics.HTTP_SERVER_REQUEST_DURATION, 42, Map.of("http.route", "/api/users/me"));

        org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger("io.modularmonolith.test.telemetry");
        String base = "http://127.0.0.1:" + server.getAddress().getPort() + "/";
        try (OtlpHttpExporter exporter = new OtlpHttpExporter("ModularMonolith.Test", base, serializer.objectMapper(), registry, 100)) {
            exporter.start();
            try (TraceContext.SpanScope span = TraceContext.startSpan("logs", TraceContext.SpanKind.INTERNAL,
                    "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", Map.of())) {
                assertEquals("4bf92f3577b34da6a3ce929d0e0e4736", span.context().traceId());
                log.warn("stock is low for {}", "GPU-1");
            }
            log.error("failed", new IllegalStateException("boom"));
            log.info("info");
            Thread.sleep(300);
        } finally {
            server.stop(0);
        }
        log.warn("after close, nothing is exported");

        tools.jackson.databind.ObjectMapper json = serializer.objectMapper();
        tools.jackson.databind.JsonNode metrics = null;
        List<tools.jackson.databind.JsonNode> records = new java.util.ArrayList<>();
        for (String[] request : received) {
            tools.jackson.databind.JsonNode body = json.readTree(request[1]);
            if (request[0].equals("/v1/metrics")) {
                metrics = body.at("/resourceMetrics/0/scopeMetrics/0/metrics");
            } else if (request[0].equals("/v1/logs")) {
                body.at("/resourceLogs/0/scopeLogs/0/logRecords").forEach(r -> {
                    if (r.toString().contains("io.modularmonolith.test.telemetry")) {
                        records.add(r);
                    }
                });
            }
        }
        assertNotNull(metrics);
        Map<String, tools.jackson.databind.JsonNode> byName = new java.util.HashMap<>();
        metrics.forEach(m -> byName.put(m.get("name").asString(), m));
        assertEquals("3", byName.get(Metrics.OUTBOX_DISPATCHED).at("/sum/dataPoints/0/asInt").asString());
        assertTrue(byName.get(Metrics.OUTBOX_DISPATCHED).at("/sum/isMonotonic").asBoolean());
        assertEquals("{message}", byName.get(Metrics.OUTBOX_DISPATCHED).get("unit").asString());
        assertEquals("{event}", byName.get(Metrics.EVENT_BUS_PUBLISHED).get("unit").asString());
        assertEquals("{delivery}", byName.get(Metrics.EVENT_BUS_DELIVERED).get("unit").asString());
        tools.jackson.databind.JsonNode point = byName.get(Metrics.HTTP_SERVER_REQUEST_DURATION).at("/histogram/dataPoints/0");
        assertEquals("s", byName.get(Metrics.HTTP_SERVER_REQUEST_DURATION).get("unit").asString());
        assertEquals("2", point.get("count").asString());
        assertEquals(Metrics.HTTP_DURATION_BOUNDS.size() + 1, point.get("bucketCounts").size());
        assertEquals("1", point.at("/bucketCounts/0").asString());
        assertEquals("1", point.at("/bucketCounts/14").asString());

        assertEquals(List.of("WARN", "ERROR", "INFO"), records.stream().map(r -> r.get("severityText").asString()).toList());
        assertEquals(13, records.get(0).get("severityNumber").asInt());
        assertEquals("stock is low for GPU-1", records.get(0).at("/body/stringValue").asString());
        assertEquals("4bf92f3577b34da6a3ce929d0e0e4736", records.get(0).get("traceId").asString());
        assertNull(records.get(1).get("traceId"));
        assertEquals(17, records.get(1).get("severityNumber").asInt());
        assertTrue(records.get(1).toString().contains("boom"));
    }

    @Test
    void eventBusAndPresentationHelpersCoverEdgeCases() throws Exception {
        EventBusOptions clamped = new EventBusOptions(1, 0, 0);
        assertEquals(16, clamped.channelCapacity());
        assertEquals(1, clamped.maxDeliveryAttempts());
        assertEquals(1, clamped.initialRetryDelayMs());
        assertEquals(1024, EventBusOptions.defaults().channelCapacity());

        EventBusSubscriptions emptyRegistry = new EventBusSubscriptions();
        assertEquals("integration-event", EventBusSubscriptions.buildTopicName("IntegrationEvent"));
        assertThrows(IllegalArgumentException.class, () -> emptyRegistry.subscribe(
                SampleIntegrationEvent.class, "  ", "H", new IIntegrationEventHandler<>() {
                    @Override
                    public Class<SampleIntegrationEvent> eventType() {
                        return SampleIntegrationEvent.class;
                    }

                    @Override
                    public void handle(SampleIntegrationEvent event) {
                    }
                }));

        SubscriptionDispatcher emptyDispatcher = new SubscriptionDispatcher(new EventBusOptions(32, 2, 10));
        try (InMemoryEventBus emptyBus = new InMemoryEventBus(emptyRegistry, emptyDispatcher, 32)) {
            emptyBus.start();
            emptyBus.start(); // idempotent
            assertFalse(new EventBusDiagnostics(emptyBus, emptyRegistry, emptyDispatcher).replayDeadLetter(UUID.randomUUID()));
            assertThrows(IllegalStateException.class, () -> emptyRegistry.subscribe(
                    SampleIntegrationEvent.class, "late.sub", "H", new IIntegrationEventHandler<>() {
                        @Override
                        public Class<SampleIntegrationEvent> eventType() {
                            return SampleIntegrationEvent.class;
                        }

                        @Override
                        public void handle(SampleIntegrationEvent event) {
                        }
                    }));
        }

        // Duplicate subscription names are rejected
        EventBusSubscriptions dupRegistry = new EventBusSubscriptions();
        IIntegrationEventHandler<SampleIntegrationEvent> noopHandler = new IIntegrationEventHandler<>() {
            @Override
            public Class<SampleIntegrationEvent> eventType() {
                return SampleIntegrationEvent.class;
            }

            @Override
            public void handle(SampleIntegrationEvent event) {
            }
        };
        dupRegistry.subscribe(SampleIntegrationEvent.class, "same.sub", null, noopHandler);
        assertThrows(IllegalStateException.class,
                () -> dupRegistry.subscribe(SampleIntegrationEvent.class, "SAME.SUB", null, noopHandler));
        assertEquals(1, dupRegistry.freeze().size());

        // GlobalRestExceptionHandler
        GlobalRestExceptionHandler handler = new GlobalRestExceptionHandler();
        assertEquals(HttpStatus.BAD_REQUEST, handler.handleBadRequest(
                new MissingServletRequestParameterException("page", "Integer")).getStatusCode());
        assertEquals(HttpStatus.NOT_FOUND,
                handler.handleNotFound(new NoResourceFoundException(HttpMethod.GET, "/missing", "/missing")).getStatusCode());
        MockHttpServletRequest req500 = new MockHttpServletRequest("GET", "/boom");
        Logger exceptionLogger = (Logger) org.slf4j.LoggerFactory.getLogger(GlobalRestExceptionHandler.class);
        Level prevExceptionLogLevel = exceptionLogger.getLevel();
        exceptionLogger.setLevel(Level.OFF);
        try {
            assertEquals(HttpStatus.INTERNAL_SERVER_ERROR,
                    handler.handleUnexpected(new RuntimeException("kaboom"), req500).getStatusCode());
        } finally {
            exceptionLogger.setLevel(prevExceptionLogLevel);
        }

        // AuthAndTraceInterceptor
        RequestAuthenticator mockAuth = mock(RequestAuthenticator.class);
        AuthenticatedUser buyer = new AuthenticatedUser(
                UUID.randomUUID(), "id-1", "buyer@example.com", Set.of("Customer"), Set.of("orders:read"));
        when(mockAuth.authenticate("Bearer valid")).thenReturn(RequestAuthenticator.AuthResult.authorized(buyer));
        when(mockAuth.authenticate("Bearer forbidden")).thenReturn(RequestAuthenticator.AuthResult.authorized(
                new AuthenticatedUser(UUID.randomUUID(), "id-2", "low@example.com", Set.of("Guest"), Set.of())));
        when(mockAuth.authenticate(null)).thenReturn(RequestAuthenticator.AuthResult.unauthorized());

        AuthAndTraceInterceptor interceptor = new AuthAndTraceInterceptor(mockAuth);
        DummyController ctrl = new DummyController();
        Method protectedMethod = DummyController.class.getMethod("protectedAction");
        Method publicMethod = DummyController.class.getMethod("publicAction");

        MockHttpServletRequest optReq = new MockHttpServletRequest("OPTIONS", "/api/users/me");
        MockHttpServletResponse optRes = new MockHttpServletResponse();
        assertTrue(interceptor.preHandle(optReq, optRes, new Object()));
        assertNotNull(optRes.getHeader("traceparent"));
        interceptor.afterCompletion(optReq, optRes, new Object(), null);

        MockHttpServletRequest nonHandlerReq = new MockHttpServletRequest("GET", "/health");
        MockHttpServletResponse nonHandlerRes = new MockHttpServletResponse();
        assertTrue(interceptor.preHandle(nonHandlerReq, nonHandlerRes, new Object()));
        interceptor.afterCompletion(nonHandlerReq, nonHandlerRes, new Object(), new IOException("err"));

        MockHttpServletRequest pubReq = new MockHttpServletRequest("GET", "/pub");
        MockHttpServletResponse pubRes = new MockHttpServletResponse();
        assertTrue(interceptor.preHandle(pubReq, pubRes, new HandlerMethod(ctrl, publicMethod)));
        interceptor.afterCompletion(pubReq, pubRes, ctrl, null);

        MockHttpServletRequest unauthReq = new MockHttpServletRequest("GET", "/api/users/me");
        MockHttpServletResponse unauthRes = new MockHttpServletResponse();
        assertFalse(interceptor.preHandle(unauthReq, unauthRes, new HandlerMethod(ctrl, protectedMethod)));
        assertEquals(401, unauthRes.getStatus());
        interceptor.afterCompletion(unauthReq, unauthRes, ctrl, null);

        MockHttpServletRequest forbReq = new MockHttpServletRequest("GET", "/api/users/me");
        forbReq.addHeader("Authorization", "Bearer forbidden");
        MockHttpServletResponse forbRes = new MockHttpServletResponse();
        assertFalse(interceptor.preHandle(forbReq, forbRes, new HandlerMethod(ctrl, protectedMethod)));
        assertEquals(403, forbRes.getStatus());
        interceptor.afterCompletion(forbReq, forbRes, ctrl, null);

        MockHttpServletRequest okReq = new MockHttpServletRequest("GET", "/api/users/me");
        okReq.addHeader("Authorization", "Bearer valid");
        MockHttpServletResponse okRes = new MockHttpServletResponse();
        assertTrue(interceptor.preHandle(okReq, okRes, new HandlerMethod(ctrl, protectedMethod)));
        assertEquals(buyer, AppAuthContext.currentUser(okReq));
        interceptor.afterCompletion(okReq, okRes, ctrl, null);

        assertNull(AppAuthContext.currentUser(new MockHttpServletRequest()));

    }

    private static String signCustom(JWTClaimsSet claims, byte[] secret, JWSAlgorithm alg) throws Exception {
        SignedJWT jwt = new SignedJWT(new JWSHeader(alg), claims);
        jwt.sign(new MACSigner(secret));
        return jwt.serialize();
    }

    private static String signEc(JWTClaimsSet claims, ECKey key) throws Exception {
        JWSHeader header = new JWSHeader.Builder(JWSAlgorithm.ES256).keyID(key.getKeyID()).build();
        SignedJWT jwt = new SignedJWT(header, claims);
        jwt.sign(new ECDSASigner(key));
        return jwt.serialize();
    }
}
