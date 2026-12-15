import { createHash, webcrypto } from "node:crypto";
import { SignJWT, createRemoteJWKSet, jwtVerify } from "jose";
import type { ExternalIdentityInfo } from "./auth.js";
import { newUuid } from "../domain/index.js";
import type { JwtConfig, OidcConfig } from "../config.js";

const CLOCK_SKEW_SECONDS = 30;
const ALLOWED_OIDC_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

export interface VerifiedJwtClaims {
  readonly [key: string]: unknown;
  readonly sub?: string;
  readonly email?: string;
  readonly iss?: string;
  readonly aud?: string | readonly string[];
  readonly exp?: number;
  readonly nbf?: number;
  readonly iat?: number;
}

export class HmacJwtProvider {
  private readonly config: JwtConfig;
  private key: Promise<webcrypto.CryptoKey> | null = null;

  public constructor(config: JwtConfig) {
    this.config = config;
  }

  /** The HMAC key, imported once: given the raw bytes, jose imports them again for every token. */
  private signingKey(): Promise<webcrypto.CryptoKey> {
    this.key ??= webcrypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(this.config.secretKey),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign", "verify"],
    );
    return this.key;
  }

  public async createToken(
    userId: string,
    identityId: string,
    email: string,
    roles: readonly string[],
  ): Promise<string> {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const expSeconds = nowSeconds + this.config.expirationInMinutes * 60;

    return await new SignJWT({
      nameid: identityId,
      email,
      role: roles.length === 1 ? roles[0] : [...roles],
    })
      .setProtectedHeader({ alg: "HS512", typ: "JWT" })
      .setSubject(userId)
      .setJti(newUuid())
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setIssuedAt(nowSeconds)
      .setNotBefore(nowSeconds)
      .setExpirationTime(expSeconds)
      .sign(await this.signingKey());
  }

  public async verifyToken(token: string): Promise<VerifiedJwtClaims | null> {
    try {
      const { payload } = await jwtVerify(token, await this.signingKey(), {
        algorithms: ["HS512"],
        issuer: this.config.issuer,
        audience: this.config.audience,
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["exp", "iss", "aud", "sub"],
      });
      return payload as VerifiedJwtClaims;
    } catch {
      return null;
    }
  }
}

interface CachedOidcContext {
  readonly issuer: string;
  readonly jwksUri: string;
  readonly jwks: ReturnType<typeof createRemoteJWKSet>;
  readonly expiresAtMs: number;
}

/** How long discovery metadata is trusted before it is fetched again. */
const OIDC_METADATA_TTL_MS = 5 * 60_000;
/** After a failed refresh the last good metadata is kept, and the refresh is retried after this delay. */
const OIDC_REFRESH_RETRY_MS = 30_000;
/** The discovery request is abandoned after this long, so a hung identity provider never stalls requests. */
export const OIDC_DISCOVERY_TIMEOUT_MS = 10_000;

export class OidcJwtVerifier {
  private readonly oidc: OidcConfig;
  private cached: CachedOidcContext | null = null;
  private refreshing: Promise<CachedOidcContext | null> | null = null;

  public constructor(oidc: OidcConfig) {
    this.oidc = oidc;
  }

  public async verifyToken(token: string): Promise<VerifiedJwtClaims | null> {
    try {
      const ctx = await this.loadOidcContext();
      if (!ctx || !this.oidc.audience) {
        return null;
      }

      const verifyOptions: Parameters<typeof jwtVerify>[2] = {
        algorithms: [...ALLOWED_OIDC_ALGORITHMS],
        issuer: ctx.issuer,
        clockTolerance: CLOCK_SKEW_SECONDS,
        requiredClaims: ["exp", "iss", "aud", "sub"],
        audience: this.oidc.audience,
      };

      const { payload } = await jwtVerify(token, ctx.jwks, verifyOptions);
      return payload as VerifiedJwtClaims;
    } catch {
      return null;
    }
  }

  /** Concurrent requests share one in-flight discovery; when it fails they keep using the last good metadata. */
  private async loadOidcContext(): Promise<CachedOidcContext | null> {
    if (this.cached && Date.now() < this.cached.expiresAtMs) {
      return this.cached;
    }
    this.refreshing ??= this.discover()
      .catch(() => null)
      .then((fresh) => {
        this.refreshing = null;
        if (fresh) {
          this.cached = fresh;
        } else if (this.cached) {
          this.cached = { ...this.cached, expiresAtMs: Date.now() + OIDC_REFRESH_RETRY_MS };
        }
        return this.cached;
      });
    return this.refreshing;
  }

  private async discover(): Promise<CachedOidcContext | null> {
    if (!this.oidc.authority) {
      return null;
    }
    const base = this.oidc.authority.replace(/\/+$/, "");
    const metadataUrl = this.oidc.metadataAddress?.trim();
    const discoveryUrl = metadataUrl && metadataUrl.length > 0 ? metadataUrl : `${base}/.well-known/openid-configuration`;
    if (
      this.oidc.requireHttpsMetadata &&
      (!base.toLowerCase().startsWith("https://") || !discoveryUrl.toLowerCase().startsWith("https://"))
    ) {
      return null;
    }

    const discoveryResp = await fetch(discoveryUrl, { signal: AbortSignal.timeout(OIDC_DISCOVERY_TIMEOUT_MS) });
    if (!discoveryResp.ok) {
      return null;
    }
    const discovery = (await discoveryResp.json()) as { issuer?: string; jwks_uri?: string };
    if (!discovery.jwks_uri || !discovery.issuer) {
      return null;
    }
    if (
      this.oidc.requireHttpsMetadata &&
      !discovery.jwks_uri.toLowerCase().startsWith("https://")
    ) {
      return null;
    }

    // The key set keeps its own cache, so it is reused while the provider still points at the same URI.
    const jwks =
      this.cached?.jwksUri === discovery.jwks_uri
        ? this.cached.jwks
        : createRemoteJWKSet(new URL(discovery.jwks_uri), { cacheMaxAge: OIDC_METADATA_TTL_MS });
    return {
      issuer: discovery.issuer,
      jwksUri: discovery.jwks_uri,
      jwks,
      expiresAtMs: Date.now() + OIDC_METADATA_TTL_MS,
    };
  }
}

/** The claim .NET maps `sub` to when inbound claim mapping is on; some identity providers send it as is. */
const NAME_IDENTIFIER_CLAIM = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier";

/** The configured identity claim, then `sub`, `oid` and the name identifier claim, as .NET resolves it. */
function readSubject(claims: VerifiedJwtClaims, identityClaimType: string): string | null {
  for (const name of [identityClaimType, "sub", "oid", NAME_IDENTIFIER_CLAIM]) {
    const value = claims[name];
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
  }
  return null;
}

export function extractExternalIdentity(
  claims: VerifiedJwtClaims,
  oidc: OidcConfig,
): ExternalIdentityInfo | null {
  const issuer = claims.iss;
  const rawIdentity = readSubject(claims, oidc.identityClaimType);
  if (typeof issuer !== "string" || !issuer.trim() || rawIdentity === null) {
    return null;
  }

  const digest = createHash("sha256").update(issuer + "\0" + rawIdentity).digest("hex");
  const email =
    readClaimString(claims, oidc.emailClaimType) ??
    readClaimString(claims, "preferred_username") ??
    readClaimString(claims, "upn") ??
    readClaimString(claims, "email") ??
    `${digest}@external.idp.local`;

  let firstName = readClaimString(claims, oidc.firstNameClaimType);
  let lastName = readClaimString(claims, oidc.lastNameClaimType);

  if (!firstName) {
    const fullName =
      readClaimString(claims, oidc.fullNameClaimType) ?? readClaimString(claims, "name");
    if (fullName) {
      const spaceIdx = fullName.trim().indexOf(" ");
      if (spaceIdx > 0) {
        firstName = fullName.trim().slice(0, spaceIdx);
        lastName = lastName ?? fullName.trim().slice(spaceIdx + 1);
      } else {
        firstName = fullName.trim();
        lastName = lastName ?? "User";
      }
    } else {
      firstName = email.split("@")[0] ?? "User";
      lastName = lastName ?? "User";
    }
  }

  return {
    identityId: "oidc:" + digest,
    email: email.trim().toLowerCase(),
    firstName: firstName.trim(),
    lastName: lastName && lastName.trim().length > 0 ? lastName.trim() : "User",
  };
}

export function readClaimString(claims: VerifiedJwtClaims, claimName: string): string | null {
  const val = claims[claimName];
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}
