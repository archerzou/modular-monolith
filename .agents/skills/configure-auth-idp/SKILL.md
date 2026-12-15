---
name: configure-auth-idp
description: >-
  Configures plug-and-play external OIDC Identity Providers (Clerk, Auth0, Microsoft Entra ID,
  AWS Cognito, WorkOS, Supabase Auth, Zitadel, or Keycloak) for Authentication while keeping
  RBAC Authorization inside the Users module. Use this skill when connecting an external IdP
  or customizing authentication claim mappings.
---

# Plug-and-Play External OIDC Authentication + In-App Authorization

## Design Principle

The app cleanly separates **Authentication** from **Authorization**:
1. **Authentication (`Who are you?`)**: Handled via standard OpenID Connect (OIDC) Discovery (`/.well-known/openid-configuration` + JWKS) when `Authentication:Mode = "Oidc"`, or zero-dependency symmetric JWT (`LocalJwt`) in local dev and automated tests. **Zero vendor SDKs or proprietary Admin REST clients are needed on the backend.**
2. **Just-In-Time (JIT) Provisioning**: On a user's first authenticated API call, `CustomClaimsTransformation` extracts `(iss, sub, email, given_name, family_name)` from the validated OIDC token and atomically provisions a local `User` (`PasswordHash = null`, `IdentityId = issuer-scoped subject key`, default `Customer` role) in `users.users`, raising `UserRegisteredDomainEvent` so downstream modules (`Orders`) sync their local projections automatically.
3. **Authorization (`What can you do?`)**: Managed 100% inside the monolith via `IPermissionService` (`users.roles` + `users.role_permissions`, cached in memory for 5 minutes) and enforced on endpoints via `.RequirePermission("orders:create")`.

## Drop-In `.env` Recipes

Set `AUTH_MODE=Oidc` in `.env` (this automatically disables `/api/users/login` and `/api/users/register` password endpoints) and supply your provider's issuer URL and audience:

### Clerk
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://<your-clerk-frontend-api>.clerk.accounts.dev
AUTH_OIDC_AUDIENCE=modular-monolith-api
```

### Auth0
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://<your-tenant>.us.auth0.com/
AUTH_OIDC_AUDIENCE=https://api.example.com
```

### Microsoft Entra ID (Azure AD v2.0)
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://login.microsoftonline.com/<tenant-id>/v2.0
AUTH_OIDC_AUDIENCE=api://<client-id>
```

### AWS Cognito
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://cognito-idp.<region>.amazonaws.com/<user-pool-id>
AUTH_OIDC_AUDIENCE=<app-client-id>
```

### WorkOS (AuthKit)
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://<your-authkit-domain>.authkit.app
AUTH_OIDC_AUDIENCE=<workos-client-id>
```

### Supabase Auth
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://<project-ref>.supabase.co/auth/v1
AUTH_OIDC_AUDIENCE=authenticated
```

### Zitadel
```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=https://<your-instance>.zitadel.cloud
AUTH_OIDC_AUDIENCE=<project-client-id>
```

### Self-Hosted Keycloak (Local Docker — Ready Out of the Box)
When scaffolding with `create-modular-monolith --auth oidc --oidc-provider keycloak` (or booting this repo with `docker compose --profile keycloak up -d`), Keycloak starts at `http://localhost:8081` with a pre-imported `modular-monolith` realm (`infra/keycloak/modular-monolith-realm.json`), the `modular-monolith-web` public PKCE client (`aud: "modular-monolith-api"`), and all 4 demo personas (`admin@example.com`, `catalog@example.com`, `warehouse@example.com`, `buyer@example.com`).

```dotenv
AUTH_MODE=Oidc
AUTH_OIDC_AUTHORITY=http://localhost:8081/realms/modular-monolith
AUTH_OIDC_AUDIENCE=modular-monolith-api
AUTH_OIDC_REQUIRE_HTTPS=false
# Inside Docker Compose, set backchannel discovery so the API reaches Keycloak over the internal network
# while keeping `iss` = http://localhost:8081/realms/modular-monolith (enabled via KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true):
AUTH_OIDC_METADATA_ADDRESS=http://keycloak:8080/realms/modular-monolith/.well-known/openid-configuration
```

## Promoting an External OIDC User's Role

Once a user authenticates once (JIT-provisioned as `Customer`), an `Admin` can promote them via `PUT /api/users/{id}/role` (`Admin`, `CatalogManager`, `WarehouseOperator`, `Customer`), which immediately invalidates their cached permission set.
