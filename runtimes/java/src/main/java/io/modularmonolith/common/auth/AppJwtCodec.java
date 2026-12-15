package io.modularmonolith.common.auth;

import com.nimbusds.jose.JWSAlgorithm;
import com.nimbusds.jose.JWSHeader;
import com.nimbusds.jose.JWSVerifier;
import com.nimbusds.jose.crypto.MACSigner;
import com.nimbusds.jose.crypto.MACVerifier;
import com.nimbusds.jose.jwk.source.JWKSource;
import com.nimbusds.jose.jwk.source.JWKSourceBuilder;
import com.nimbusds.jose.proc.JWSVerificationKeySelector;
import com.nimbusds.jose.proc.SecurityContext;
import com.nimbusds.jose.util.JSONObjectUtils;
import com.nimbusds.jwt.JWTClaimsSet;
import com.nimbusds.jwt.SignedJWT;
import com.nimbusds.jwt.proc.ConfigurableJWTProcessor;
import com.nimbusds.jwt.proc.DefaultJWTClaimsVerifier;
import com.nimbusds.jwt.proc.DefaultJWTProcessor;
import io.modularmonolith.common.AppEnvironmentConfig;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Collection;
import java.util.Date;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.UUID;

public final class AppJwtCodec {
    public record VerifiedClaims(
            String subject,
            String identityId,
            String email,
            String givenName,
            String familyName,
            String fullName,
            Set<String> roles) {
    }

    private static final long CLOCK_SKEW_SECONDS = 30L;
    private static final Set<JWSAlgorithm> ALLOWED_OIDC_ALGS = Set.of(
            JWSAlgorithm.RS256,
            JWSAlgorithm.RS384,
            JWSAlgorithm.RS512,
            JWSAlgorithm.PS256,
            JWSAlgorithm.PS384,
            JWSAlgorithm.PS512,
            JWSAlgorithm.ES256,
            JWSAlgorithm.ES384,
            JWSAlgorithm.ES512);

    private final AppEnvironmentConfig config;
    private final byte[] secretBytes;
    private final Object oidcInitLock = new Object();
    private volatile ConfigurableJWTProcessor<SecurityContext> oidcProcessor;

    public AppJwtCodec(AppEnvironmentConfig config) {
        this.config = config;
        this.secretBytes = config.jwtSecretKey().getBytes(StandardCharsets.UTF_8);
    }

    public String createToken(UUID userId, String identityId, String email, Collection<String> roles) {
        try {
            Instant now = Instant.now();
            Instant exp = now.plusSeconds(config.jwtExpirationMinutes() * 60L);

            JWTClaimsSet claims = new JWTClaimsSet.Builder()
                    .subject(userId.toString())
                    .claim("nameid", identityId)
                    .claim("email", email)
                    .claim("roles", List.copyOf(roles))
                    .jwtID(UUID.randomUUID().toString())
                    .issuer(config.jwtIssuer())
                    .audience(config.jwtAudience())
                    .issueTime(Date.from(now))
                    .notBeforeTime(Date.from(now))
                    .expirationTime(Date.from(exp))
                    .build();

            SignedJWT jwt = new SignedJWT(new JWSHeader(JWSAlgorithm.HS512), claims);
            jwt.sign(new MACSigner(secretBytes));
            return jwt.serialize();
        } catch (Exception ex) {
            throw new IllegalStateException("Failed to sign HS512 JWT.", ex);
        }
    }

    public Optional<VerifiedClaims> verifyToken(String rawToken) {
        try {
            JWTClaimsSet claims = config.isOidcMode()
                    ? verifyOidcToken(rawToken)
                    : verifyLocalHs512Token(rawToken);
            if (claims == null) {
                return Optional.empty();
            }
            return mapClaims(claims, config.isOidcMode());
        } catch (Exception ex) {
            return Optional.empty();
        }
    }

    private JWTClaimsSet verifyLocalHs512Token(String rawToken) throws Exception {
        SignedJWT jwt = SignedJWT.parse(rawToken);
        if (!JWSAlgorithm.HS512.equals(jwt.getHeader().getAlgorithm())) {
            return null;
        }
        JWSVerifier verifier = new MACVerifier(secretBytes);
        if (!jwt.verify(verifier)) {
            return null;
        }

        JWTClaimsSet claims = jwt.getJWTClaimsSet();
        Instant now = Instant.now();

        Date exp = claims.getExpirationTime();
        if (exp == null || exp.toInstant().plusSeconds(CLOCK_SKEW_SECONDS).isBefore(now)) {
            return null;
        }
        Date nbf = claims.getNotBeforeTime();
        if (nbf != null && nbf.toInstant().minusSeconds(CLOCK_SKEW_SECONDS).isAfter(now)) {
            return null;
        }
        if (!config.jwtIssuer().equals(claims.getIssuer())) {
            return null;
        }
        List<String> aud = claims.getAudience();
        if (aud == null || !aud.contains(config.jwtAudience())) {
            return null;
        }
        return claims;
    }

    private JWTClaimsSet verifyOidcToken(String rawToken) throws Exception {
        SignedJWT jwt = SignedJWT.parse(rawToken);
        if (!ALLOWED_OIDC_ALGS.contains(jwt.getHeader().getAlgorithm())) {
            return null;
        }
        ConfigurableJWTProcessor<SecurityContext> processor = getOrInitOidcProcessor();
        return processor.process(jwt, null);
    }

    private ConfigurableJWTProcessor<SecurityContext> getOrInitOidcProcessor() throws Exception {
        ConfigurableJWTProcessor<SecurityContext> existing = oidcProcessor;
        if (existing != null) {
            return existing;
        }
        synchronized (oidcInitLock) {
            if (oidcProcessor != null) {
                return oidcProcessor;
            }
            String authority = config.oidcAuthority().replaceAll("/+$", "");
            String metadataAddress = config.oidcMetadataAddress();
            String discoveryUrl = (metadataAddress != null && !metadataAddress.isBlank())
                    ? metadataAddress.trim()
                    : authority + "/.well-known/openid-configuration";
            if (config.oidcRequireHttpsMetadata()
                    && (!authority.toLowerCase(Locale.ROOT).startsWith("https://")
                            || !discoveryUrl.toLowerCase(Locale.ROOT).startsWith("https://"))) {
                throw new IllegalStateException("OIDC authority and metadata URL must use https://.");
            }
            Map<String, Object> discovery;
            try (HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build()) {
                HttpRequest req = HttpRequest.newBuilder(URI.create(discoveryUrl))
                        .timeout(Duration.ofSeconds(5))
                        .GET()
                        .build();
                HttpResponse<String> resp = http.send(req, HttpResponse.BodyHandlers.ofString(StandardCharsets.UTF_8));
                if (resp.statusCode() < 200 || resp.statusCode() >= 300) {
                    throw new IllegalStateException("OIDC discovery failed with status " + resp.statusCode());
                }
                discovery = JSONObjectUtils.parse(resp.body());
            }

            String jwksUri = JSONObjectUtils.getString(discovery, "jwks_uri");
            if (jwksUri == null || jwksUri.isBlank()) {
                throw new IllegalStateException("OIDC discovery document missing jwks_uri.");
            }
            if (config.oidcRequireHttpsMetadata() && !jwksUri.toLowerCase(Locale.ROOT).startsWith("https://")) {
                throw new IllegalStateException("OIDC jwks_uri must use https://.");
            }

            String discoveredIssuer = JSONObjectUtils.getString(discovery, "issuer");
            String expectedIssuer = config.oidcAuthority().trim();
            if (!expectedIssuer.equals(discoveredIssuer)) {
                throw new IllegalStateException("OIDC discovery issuer does not match the configured authority.");
            }

            JWKSource<SecurityContext> jwkSource = JWKSourceBuilder
                    .create(URI.create(jwksUri).toURL())
                    .build();

            ConfigurableJWTProcessor<SecurityContext> processor = new DefaultJWTProcessor<>();
            processor.setJWSKeySelector(new JWSVerificationKeySelector<>(ALLOWED_OIDC_ALGS, jwkSource));

            Set<String> acceptedAudiences = Set.of(config.oidcAudience());
            JWTClaimsSet exactMatch = new JWTClaimsSet.Builder()
                    .issuer(expectedIssuer)
                    .build();
            DefaultJWTClaimsVerifier<SecurityContext> claimsVerifier =
                    new DefaultJWTClaimsVerifier<>(acceptedAudiences, exactMatch, Set.of("exp"), null);
            claimsVerifier.setMaxClockSkew((int) CLOCK_SKEW_SECONDS);
            processor.setJWTClaimsSetVerifier(claimsVerifier);

            oidcProcessor = processor;
            return processor;
        }
    }

    static String externalIdentityKey(String issuer, String subject) {
        try {
            byte[] bytes = (issuer + '\0' + subject).getBytes(StandardCharsets.UTF_8);
            return "oidc:" + java.util.HexFormat.of().formatHex(
                    java.security.MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (java.security.NoSuchAlgorithmException ex) {
            throw new IllegalStateException(ex);
        }
    }

    private static Optional<VerifiedClaims> mapClaims(JWTClaimsSet claims, boolean external) {
        String sub = claims.getSubject();
        if (external && (sub == null || sub.isBlank())) {
            return Optional.empty();
        }
        String identityId = external ? externalIdentityKey(claims.getIssuer(), sub) : firstNonBlank(
                stringClaim(claims, "nameid"),
                sub,
                stringClaim(claims, "oid"));
        if (identityId == null || identityId.isBlank()) {
            return Optional.empty();
        }

        String fallbackEmailLocalPart = external ? identityId.substring("oidc:".length()) : identityId;
        String email = firstNonBlank(
                stringClaim(claims, "email"),
                stringClaim(claims, "preferred_username"),
                stringClaim(claims, "upn"),
                fallbackEmailLocalPart + "@external.idp.local");

        Set<String> roles = new LinkedHashSet<>();
        Object rolesClaim = claims.getClaim("roles");
        if (rolesClaim instanceof Collection<?> col) {
            for (Object item : col) {
                if (item != null) {
                    roles.add(item.toString());
                }
            }
        }
        String singleRole = stringClaim(claims, "http://schemas.microsoft.com/ws/2008/06/identity/claims/role");
        if (singleRole != null && !singleRole.isBlank()) {
            roles.add(singleRole);
        }

        return Optional.of(new VerifiedClaims(
                sub != null ? sub : identityId,
                identityId,
                email,
                stringClaim(claims, "given_name"),
                stringClaim(claims, "family_name"),
                stringClaim(claims, "name"),
                Set.copyOf(roles)));
    }

    private static String stringClaim(JWTClaimsSet claims, String name) {
        Object val = claims.getClaim(name);
        return val != null ? val.toString() : null;
    }

    private static String firstNonBlank(String... values) {
        for (String v : values) {
            if (v != null && !v.isBlank()) {
                return v.trim();
            }
        }
        return null;
    }
}
