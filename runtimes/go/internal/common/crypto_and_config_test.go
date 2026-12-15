package common_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/auth"
	"github.com/m-jovanovic/modular-monolith/runtimes/go/internal/common/outbox"
)

func TestArgon2idCrossRuntimeVectorAndConstantTimeVerification(t *testing.T) {
	hasher := auth.NewArgon2idPasswordHasher()

	salt, err := hex.DecodeString("000102030405060708090A0B0C0D0E0F")
	if err != nil {
		t.Fatalf("failed to decode test salt: %v", err)
	}

	got := hasher.HashWithSalt("Demo!Admin123", salt)
	const wantArgon2 = "$argon2id$v=19$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY"
	if got != wantArgon2 {
		t.Fatalf("Argon2id PHC vector mismatch:\n got: %s\nwant: %s", got, wantArgon2)
	}

	if !hasher.Verify("Demo!Admin123", wantArgon2) {
		t.Fatalf("expected Verify to succeed for matching Argon2id PHC password")
	}
	if hasher.Verify("Demo!Wrong123", wantArgon2) {
		t.Fatalf("expected Verify to fail for wrong password")
	}

	// Argon2id is the only accepted format: a PBKDF2-shaped hash never verifies.
	const pbkdf2Shaped = "052FA53CFC3153F254681FEAA8AD99823A64DF0C897AA211AC06E8236D1A56BF-000102030405060708090A0B0C0D0E0F"
	if hasher.Verify("Demo!Admin123", pbkdf2Shaped) {
		t.Fatalf("expected Verify to reject a non-Argon2id hash")
	}

	malformed := []string{
		"malformed-hash",
		"nohyphen",
		"ZZZZ-0001",
		"$argon2id$v=18$m=19456,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$badparam$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$m=bad,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$x=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$m=19456,t=2,p=99$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$m=4,t=2,p=1$AAECAwQFBgcICQoLDA0ODw$hFDIdEJ2XZhoZoy4PXLzYUEuMaEMBvk96XyNVwczjpY",
		"$argon2id$v=19$m=19456,t=2,p=1$!!!$!!!",
	}
	for _, bad := range malformed {
		if hasher.Verify("Demo!Admin123", bad) {
			t.Fatalf("expected Verify to reject malformed hash %q", bad)
		}
	}

	randomHash, err := hasher.Hash("Secret!Password1")
	if err != nil {
		t.Fatalf("Hash failed: %v", err)
	}
	if !strings.HasPrefix(randomHash, "$argon2id$v=19$m=19456,t=2,p=1$") {
		t.Fatalf("expected Argon2id PHC prefix, got %s", randomHash)
	}
	if !hasher.Verify("Secret!Password1", randomHash) {
		t.Fatal("expected random-salt Hash to verify")
	}
}

func TestParseDatabaseURLAndLoadConfigFromEnv(t *testing.T) {
	directURL := "postgres://modular_monolith:modular_monolith_dev_password@postgres:5432/modular_monolith"
	parsedDirect, err := common.ParseDatabaseURL(directURL)
	if err != nil || parsedDirect != directURL {
		t.Fatalf("expected direct URL unchanged, got %q (err=%v)", parsedDirect, err)
	}

	if _, err := common.ParseDatabaseURL("   "); err == nil {
		t.Fatal("expected error for empty DB URL")
	}

	ado := "Host=postgres;Port=5432;Database=modular_monolith;Username=modular_monolith;Password=modular_monolith_dev_password;Include Error Detail=true;;invalidsegment"
	parsedADO, err := common.ParseDatabaseURL(ado)
	if err != nil {
		t.Fatalf("unexpected error parsing ADO.NET string: %v", err)
	}
	if !strings.HasPrefix(parsedADO, "postgres://modular_monolith:modular_monolith_dev_password@postgres:5432/modular_monolith") {
		t.Fatalf("unexpected parsed ADO.NET URL: %s", parsedADO)
	}

	// ADO.NET defaults + username without password
	minimalADO, err := common.ParseDatabaseURL("User=readonly;SSL Mode=require")
	if err != nil {
		t.Fatalf("unexpected error parsing minimal ADO.NET string: %v", err)
	}
	if minimalADO != "postgres://readonly@localhost:5432/modular_monolith?sslmode=require" {
		t.Fatalf("unexpected minimal ADO URL: %s", minimalADO)
	}

	// Default env loading
	t.Setenv("PORT", "8085;8086")
	t.Setenv("DATABASE_URL", "")
	t.Setenv("ConnectionStrings__Database", "")
	t.Setenv("ASPNETCORE_ENVIRONMENT", "Production")
	t.Setenv("Authentication__Mode", "LocalJwt")
	t.Setenv("Jwt__SecretKey", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef-prod")
	t.Setenv("Database__ApplyMigrationsOnStartup", "notabool")
	t.Setenv("DATABASE_APPLY_MIGRATIONS", "false")
	t.Setenv("EventBus__ChannelCapacity", "notanint")
	t.Setenv("EVENTBUS_CHANNEL_CAPACITY", "256")
	t.Setenv("Cors__AllowedOrigins__0", "https://ops.example.com")

	cfg, err := common.LoadConfigFromEnv()
	if err != nil {
		t.Fatalf("LoadConfigFromEnv failed: %v", err)
	}
	if cfg.Port != "8085" || cfg.ApplyMigrationsOnStartup || cfg.EventBusChannelCapacity != 256 {
		t.Fatalf("unexpected loaded config: %+v", cfg)
	}
	if len(cfg.CorsAllowedOrigins) != 1 || cfg.CorsAllowedOrigins[0] != "https://ops.example.com" {
		t.Fatalf("unexpected CORS origins: %+v", cfg.CorsAllowedOrigins)
	}

	// Placeholder secret outside Development should fail fast
	t.Setenv("Jwt__SecretKey", "modular-monolith-local-development-jwt-signing-key-do-not-use-in-production-64b!")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("expected error for placeholder Jwt__SecretKey outside Development")
	}

	// Short JWT secret in LocalJwt mode should fail
	t.Setenv("Jwt__SecretKey", "too-short")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("expected error for short Jwt__SecretKey in LocalJwt mode")
	}

	// Development allows unset secret fallback
	t.Setenv("ASPNETCORE_ENVIRONMENT", "Development")
	t.Setenv("Jwt__SecretKey", "")
	if devCfg, err := common.LoadConfigFromEnv(); err != nil || len(devCfg.JwtSecretKey) < 64 {
		t.Fatalf("expected Development fallback secret >= 64 bytes, got err=%v len=%d", err, len(devCfg.JwtSecretKey))
	}

	t.Setenv("Authentication__Mode", "invalid")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("invalid authentication mode must fail")
	}
	// Default CORS origins when none configured + Oidc mode requires authority
	t.Setenv("Cors__AllowedOrigins__0", "")
	t.Setenv("Authentication__Mode", "Oidc")
	t.Setenv("Authentication__Oidc__Authority", "")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("expected error for missing OidcAuthority in Oidc mode")
	}
	t.Setenv("Authentication__Oidc__Authority", "https://idp.example.com")
	if _, err := common.LoadConfigFromEnv(); err == nil {
		t.Fatal("missing OIDC audience must fail")
	}
	t.Setenv("Authentication__Oidc__Audience", "modular-monolith-api")
	cfgOidc, err := common.LoadConfigFromEnv()
	if err != nil {
		t.Fatalf("LoadConfigFromEnv in Oidc mode failed: %v", err)
	}
	if len(cfgOidc.CorsAllowedOrigins) != 4 {
		t.Fatalf("expected 4 default CORS origins, got %d", len(cfgOidc.CorsAllowedOrigins))
	}
}

func startMockOidcProvider(t *testing.T) (*httptest.Server, *ecdsa.PrivateKey, string) {
	t.Helper()
	return startMockOidcProviderWithIssuerSuffix(t, "")
}

// startMockOidcProviderWithIssuerSuffix serves discovery with issuer = server URL + suffix (Auth0 issuers end in "/").
func startMockOidcProviderWithIssuerSuffix(t *testing.T, issuerSuffix string) (*httptest.Server, *ecdsa.PrivateKey, string) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("failed generating ECDSA key: %v", err)
	}
	const kid = "modular-monolith-test-es256-1"
	xBytes := priv.PublicKey.X.FillBytes(make([]byte, 32))
	yBytes := priv.PublicKey.Y.FillBytes(make([]byte, 32))

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                                srv.URL + issuerSuffix,
				"jwks_uri":                              srv.URL + "/jwks",
				"id_token_signing_alg_values_supported": []string{"ES256"},
			})
		case "/jwks":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]any{
					{
						"kty": "EC",
						"crv": "P-256",
						"use": "sig",
						"alg": "ES256",
						"kid": kid,
						"x":   base64.RawURLEncoding.EncodeToString(xBytes),
						"y":   base64.RawURLEncoding.EncodeToString(yBytes),
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, priv, kid
}

func TestJWTRoundTripOIDCAndErrors(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef-test"
	mgr := auth.NewJWTManager(common.Config{
		AuthMode:               "LocalJwt",
		JwtIssuer:              "modular-monolith-api",
		JwtAudience:            "modular-monolith-web",
		JwtSecretKey:           secret,
		JwtExpirationInMinutes: 60,
	})

	if _, err := mgr.VerifyToken("   "); err == nil {
		t.Fatal("expected error for empty token")
	}
	if _, err := mgr.VerifyToken("not.a.jwt"); err == nil {
		t.Fatal("expected error for malformed token")
	}

	uid := uuid.New()
	token, err := mgr.CreateToken(uid, uid.String(), "admin@example.com", []string{"Admin"})
	if err != nil {
		t.Fatalf("CreateToken failed: %v", err)
	}

	claims, err := mgr.VerifyToken(token)
	if err != nil {
		t.Fatalf("VerifyToken failed: %v", err)
	}
	if claims.Subject != uid.String() || claims.Email != "admin@example.com" || claims.FirstName != "admin" || claims.LastName != "User" {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	// HS256 token must be rejected when HS512 is enforced
	hs256Tok := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub": uid.String(),
		"iss": "modular-monolith-api",
		"aud": []string{"modular-monolith-web"},
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	hs256Signed, _ := hs256Tok.SignedString([]byte(secret))
	if _, err := mgr.VerifyToken(hs256Signed); err == nil {
		t.Fatal("expected HS256 token to be rejected in HS512 LocalJwt mode")
	}

	// Without an identity claim the subject stands in for it.
	bareTok := jwt.NewWithClaims(jwt.SigningMethodHS512, jwt.MapClaims{
		"sub": uid.String(),
		"iss": "modular-monolith-api",
		"aud": []string{"modular-monolith-web"},
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	bareSigned, _ := bareTok.SignedString([]byte(secret))
	if bare, err := mgr.VerifyToken(bareSigned); err != nil || bare.IdentityID != uid.String() {
		t.Fatalf("expected the subject as identity, got %+v (err=%v)", bare, err)
	}

	// Missing sub claim should fail
	noSubTok := jwt.NewWithClaims(jwt.SigningMethodHS512, jwt.MapClaims{
		"iss": "modular-monolith-api",
		"aud": []string{"modular-monolith-web"},
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	noSubSigned, _ := noSubTok.SignedString([]byte(secret))
	if _, err := mgr.VerifyToken(noSubSigned); err == nil {
		t.Fatal("expected error for missing sub claim")
	}

	// OIDC mode with real JWKS asymmetric verification (ES256)
	idp, privKey, kid := startMockOidcProvider(t)

	// RequireHttpsMetadata=true rejects http:// authority
	strictHttpsMgr := auth.NewJWTManager(common.Config{
		AuthMode:                 "Oidc",
		OidcAuthority:            idp.URL,
		OidcAudience:             "modular-monolith-api-oidc",
		OidcRequireHttpsMetadata: true,
	})
	if _, err := strictHttpsMgr.VerifyToken("a.b.c"); err == nil {
		t.Fatal("expected RequireHttpsMetadata=true to reject http:// authority")
	}

	oidcMgr := auth.NewJWTManager(common.Config{
		AuthMode:                 "Oidc",
		JwtSecretKey:             secret,
		OidcAuthority:            idp.URL,
		OidcAudience:             "modular-monolith-api-oidc",
		OidcRequireHttpsMetadata: false,
	})

	// Symmetric HS512 token MUST be rejected in OIDC mode (no symmetric fallback!)
	forgedHs512 := jwt.NewWithClaims(jwt.SigningMethodHS512, jwt.MapClaims{
		"sub": "ext-forged",
		"iss": idp.URL,
		"aud": []string{"modular-monolith-api-oidc"},
		"exp": time.Now().Add(time.Hour).Unix(),
	})
	forgedSigned, _ := forgedHs512.SignedString([]byte(secret))
	if _, err := oidcMgr.VerifyToken(forgedSigned); err == nil {
		t.Fatal("expected symmetric HS512 token to be rejected in OIDC mode")
	}

	// Properly signed ES256 OIDC token succeeds via JWKS
	oidcTok := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
		"sub":         "ext-sub-42",
		"email":       "ext@example.com",
		"given_name":  "Grace",
		"family_name": "Hopper",
		"iss":         idp.URL,
		"aud":         []string{"modular-monolith-api-oidc"},
		"exp":         time.Now().Add(time.Hour).Unix(),
	})
	oidcTok.Header["kid"] = kid
	oidcSigned, err := oidcTok.SignedString(privKey)
	if err != nil {
		t.Fatalf("sign ES256 OIDC token failed: %v", err)
	}
	oidcClaims, err := oidcMgr.VerifyToken(oidcSigned)
	if err != nil {
		t.Fatalf("OIDC VerifyToken failed: %v", err)
	}
	expectedDigest := fmt.Sprintf("%x", sha256.Sum256([]byte(idp.URL+"\x00ext-sub-42")))
	if !oidcClaims.IsOIDC || oidcClaims.IdentityID != "oidc:"+expectedDigest || oidcClaims.Email != "ext@example.com" || oidcClaims.FirstName != "Grace" || oidcClaims.LastName != "Hopper" {
		t.Fatalf("unexpected OIDC claims: %+v", oidcClaims)
	}
	delete(oidcTok.Claims.(jwt.MapClaims), "email")
	withoutEmail, err := oidcTok.SignedString(privKey)
	if err != nil {
		t.Fatal(err)
	}
	anonymous, err := oidcMgr.VerifyToken(withoutEmail)
	if err != nil || anonymous.Email != expectedDigest+"@external.idp.local" {
		t.Fatalf("unexpected email fallback: %v, %v", anonymous.Email, err)
	}

	// A separate metadata address: discovery reads it, while tokens must carry the configured issuer.
	const issuer = "https://issuer.example.com"
	splitMgr := auth.NewJWTManager(common.Config{
		AuthMode:            "Oidc",
		OidcAuthority:       issuer,
		OidcMetadataAddress: idp.URL + "/.well-known/openid-configuration",
		OidcAudience:        "modular-monolith-api-oidc",
	})
	issuerTok := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
		"sub": "ext-sub-43", "iss": issuer, "aud": []string{"modular-monolith-api-oidc"}, "exp": time.Now().Add(time.Hour).Unix(),
	})
	issuerTok.Header["kid"] = kid
	issuerSigned, err := issuerTok.SignedString(privKey)
	if err != nil {
		t.Fatal(err)
	}
	if claims, err := splitMgr.VerifyToken(issuerSigned); err != nil || claims.Subject != "ext-sub-43" {
		t.Fatalf("metadata address verification failed: %+v, %v", claims, err)
	}

	// No authority, or one that cannot be reached, never verifies anything.
	for _, authority := range []string{"", "http://127.0.0.1:1"} {
		mgr := auth.NewJWTManager(common.Config{AuthMode: "Oidc", OidcAuthority: authority, OidcAudience: "x"})
		if _, err := mgr.VerifyToken(oidcSigned); err == nil {
			t.Fatalf("expected verification to fail for authority %q", authority)
		}
	}
}

func TestOIDCAuthorityWithTrailingSlashIsTheExactIssuer(t *testing.T) {
	idp, privKey, kid := startMockOidcProviderWithIssuerSuffix(t, "/")
	issuer := idp.URL + "/"
	mgr := auth.NewJWTManager(common.Config{AuthMode: "Oidc", OidcAuthority: issuer, OidcAudience: "modular-monolith-api-oidc"})

	sign := func(iss string) string {
		tok := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{
			"sub": "auth0|123", "iss": iss, "aud": []string{"modular-monolith-api-oidc"}, "exp": time.Now().Add(time.Hour).Unix(),
		})
		tok.Header["kid"] = kid
		signed, err := tok.SignedString(privKey)
		if err != nil {
			t.Fatal(err)
		}
		return signed
	}
	if claims, err := mgr.VerifyToken(sign(issuer)); err != nil || claims.Subject != "auth0|123" {
		t.Fatalf("a token from a trailing-slash issuer must verify: %+v, %v", claims, err)
	}
	if _, err := mgr.VerifyToken(sign(idp.URL)); err == nil {
		t.Fatal("the issuer must match exactly, trailing slash included")
	}
}

func TestClockCacheSignalAndTelemetry(t *testing.T) {
	clk := common.Clock(common.SystemClock)
	if clk.NowUTC().IsZero() {
		t.Fatal("SystemClock returned zero time")
	}

	cache := auth.NewCache()
	if _, ok := cache.Get("missing"); ok {
		t.Fatal("expected cache miss")
	}
	cache.Set("k1", "v1", time.Minute)
	if v, ok := cache.Get("k1"); !ok || v != "v1" {
		t.Fatalf("expected cache hit v1, got %v %v", v, ok)
	}
	cache.Set("expired", "old", -time.Second)
	if _, ok := cache.Get("expired"); ok {
		t.Fatal("expected expired key to miss")
	}
	cache.Remove("k1")
	if _, ok := cache.Get("k1"); ok {
		t.Fatal("expected removed key to miss")
	}

	sig := outbox.NewSignal()
	sig.Notify()
	sig.Notify() // a second notify must not block
	if _, _, ok := common.AmbientTx(context.Background()); ok {
		t.Fatal("expected no ambient tx on background context")
	}

	// Traceparent parsing edge cases
	badTPs := []string{
		"",
		"00-short-span-01",
		"00-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-zzzzzzzzzzzzzzzz-01",
		"00-00000000000000000000000000000000-00f067aa0ba902b7-01",
		"00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
	}
	for _, tp := range badTPs {
		if _, _, ok := common.ParseW3CTraceParent(tp); ok {
			t.Fatalf("expected ParseW3CTraceParent(%q) to fail", tp)
		}
	}

	tid, pid, sid, rootTP := common.GenerateChildOrRootTraceParent("invalid")
	if len(tid) != 32 || pid != "" || len(sid) != 16 || !strings.HasPrefix(rootTP, "00-"+tid+"-"+sid) {
		t.Fatalf("unexpected root traceparent: tid=%s pid=%s sid=%s tp=%s", tid, pid, sid, rootTP)
	}

	incoming := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	tid, pid, sid, child := common.GenerateChildOrRootTraceParent(incoming)
	if tid != "4bf92f3577b34da6a3ce929d0e0e4736" || pid != "00f067aa0ba902b7" || len(sid) != 16 || !strings.HasPrefix(child, "00-4bf92f3577b34da6a3ce929d0e0e4736-") {
		t.Fatalf("unexpected child trace components: tid=%s pid=%s sid=%s child=%s", tid, pid, sid, child)
	}

	// Disabled tracer
	disabled := common.NewTelemetry(common.Config{OtelServiceName: "ModularMonolith.Test"})
	if disabled.Enabled() || disabled.DisplayEndpoint() != nil {
		t.Fatal("expected tracer without endpoint to be disabled")
	}
	disabled.Start(context.Background())
	if tp := disabled.RecordSpan("noop", common.SpanKindInternal, "", time.Now().UTC(), time.Now().UTC(), nil, ""); !strings.HasPrefix(tp, "00-") {
		t.Fatalf("expected valid traceparent from disabled tracer, got %s", tp)
	}

	// gRPC-only endpoint sets display endpoint without HTTP export
	grpcOnly := common.NewTelemetry(common.Config{
		OtelServiceName: "ModularMonolith.Test",
		OtelEndpoint:    "http://otel:4317",
		OtelProtocol:    "grpc",
	})
	if !grpcOnly.Enabled() || grpcOnly.DisplayEndpoint() == nil || *grpcOnly.DisplayEndpoint() != "http://otel:4317" {
		t.Fatal("expected grpc endpoint to populate DisplayEndpoint")
	}

	// HTTP OTLP export against httptest server (both /v1/traces suffix and batch flush + cancel flush)
	var received atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		received.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	ctx, cancel := context.WithCancel(context.Background())
	tracer := common.NewTelemetry(common.Config{
		OtelServiceName: "ModularMonolith.Test",
		OtelEndpoint:    srv.URL + "/",
	})
	if !tracer.Enabled() || tracer.DisplayEndpoint() == nil {
		t.Fatal("expected HTTP OTLP tracer to be enabled")
	}
	tracer.Start(ctx)

	now := time.Now().UTC()
	// Emit 65 spans to trigger immediate batch flush (64) plus 1 remaining for cancel flush, including errMsg & endUTC < startUTC
	for i := 0; i < 65; i++ {
		errMsg := ""
		end := now.Add(time.Millisecond)
		if i == 0 {
			errMsg = "simulated span error"
			end = now.Add(-time.Second)
		}
		tracer.RecordSpan("test.span", common.SpanKindInternal, incoming, now, end, map[string]string{"k": "v"}, errMsg)
	}
	// Also verify explicit /v1/traces suffix config
	tracerSuffix := common.NewTelemetry(common.Config{
		OtelServiceName:  "ModularMonolith.Test",
		OtelHttpEndpoint: srv.URL + "/v1/traces",
	})
	if !tracerSuffix.Enabled() {
		t.Fatal("expected suffix OTLP tracer enabled")
	}

	time.Sleep(50 * time.Millisecond)
	cancel()
	time.Sleep(50 * time.Millisecond)
	if received.Load() < 1 {
		t.Fatalf("expected OTLP server to receive at least 1 batch, got %d", received.Load())
	}
}
