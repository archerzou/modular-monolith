import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OIDC_PROVIDERS, RUNTIMES } from "../src/banner.mjs";
import {
  buildAgentsMd,
  buildCiWorkflow,
  buildDockerCompose,
  buildDomainBriefMd,
  buildDotnetRootVerifyPs1,
  buildDotnetRootVerifySh,
  buildEnvExample,
  buildKeycloakRealmJson,
  buildProjectReadme,
  buildSkeletonTraefikRoutes,
} from "../src/templates.mjs";

describe("templates module", () => {
  it("buildDockerCompose sanitizes slugs, falls back to 'modular-monolith', and toggles web service", () => {
    const withUi = buildDockerCompose({
      projectName: "Acme Platform!!",
      runtime: "dotnet",
      includeUi: true,
    });
    assert.ok(withUi.includes("name: acme-platform"));
    assert.ok(withUi.includes("context: ./src/Web"));
    assert.ok(withUi.includes("container_name: acme-platform-web"));

    const nonDotnetNoUi = buildDockerCompose({
      projectName: "!!!",
      runtime: "rust",
      includeUi: false,
    });
    assert.ok(nonDotnetNoUi.includes("name: modular-monolith"));
    assert.ok(nonDotnetNoUi.includes("container_name: modular-monolith-api"));
    assert.equal(nonDotnetNoUi.includes("container_name: modular-monolith-web"), false);

    const nonDotnetWithUi = buildDockerCompose({
      projectName: "go-service",
      runtime: "go",
      includeUi: true,
    });
    assert.ok(nonDotnetWithUi.includes("context: ./web"));
    assert.equal(nonDotnetWithUi.includes("quay.io/keycloak/keycloak"), false);

    const keycloakCompose = buildDockerCompose({
      projectName: "acme-oidc",
      runtime: "dotnet",
      includeUi: true,
      authMode: "oidc",
      oidcProvider: "keycloak",
    });
    assert.ok(keycloakCompose.includes("quay.io/keycloak/keycloak:26.1"));
    assert.ok(keycloakCompose.includes("container_name: acme-oidc-keycloak"));
    assert.ok(keycloakCompose.includes("KC_HOSTNAME_BACKCHANNEL_DYNAMIC: \"true\""));
    assert.ok(keycloakCompose.includes("./infra/keycloak:/opt/keycloak/data/import:ro"));
    assert.ok(
      keycloakCompose.includes(
        "Authentication__Oidc__MetadataAddress: ${AUTH_OIDC_METADATA_ADDRESS:-http://keycloak:8080/realms/modular-monolith/.well-known/openid-configuration}",
      ),
    );
    assert.ok(keycloakCompose.includes("Authentication__Oidc__RequireHttpsMetadata: ${AUTH_OIDC_REQUIRE_HTTPS:-false}"));

    const manualOidcCompose = buildDockerCompose({
      projectName: "acme-clerk",
      runtime: "dotnet",
      includeUi: false,
      authMode: "oidc",
      oidcProvider: "clerk",
    });
    assert.equal(manualOidcCompose.includes("quay.io/keycloak/keycloak"), false);
  });

  it("buildKeycloakRealmJson produces valid realm with modular-monolith-web client, modular-monolith-api audience, and demo users", () => {
    const realm = JSON.parse(buildKeycloakRealmJson());
    assert.equal(realm.realm, "modular-monolith");
    assert.equal(realm.clients[0].clientId, "modular-monolith-web");
    assert.equal(
      realm.clients[0].protocolMappers[0].config["included.custom.audience"],
      "modular-monolith-api",
    );
    assert.equal(realm.users.length, 4);
    assert.equal(realm.users[0].email, "admin@example.com");
  });

  it("buildEnvExample configures mode, authMode, oidcProvider, and includeUi", () => {
    const localRef = buildEnvExample({
      projectName: "demo",
      mode: "reference",
      authMode: "local-jwt",
      includeUi: true,
    });
    assert.ok(localRef.includes("DATABASE_SEED_DEMO_DATA=false"));
    assert.ok(localRef.includes("AUTH_MODE=LocalJwt"));
    assert.ok(localRef.includes("CATALOG_UPSTREAM=http://api:8080"));
    assert.ok(localRef.includes("WEB_PORT=3000"));

    const oidcKeycloak = buildEnvExample({
      projectName: "demo",
      mode: "skeleton",
      authMode: "oidc",
      oidcProvider: "keycloak",
      includeUi: false,
    });
    assert.ok(oidcKeycloak.includes("DATABASE_SEED_DEMO_DATA=false"));
    assert.ok(oidcKeycloak.includes("AUTH_MODE=Oidc"));
    assert.ok(oidcKeycloak.includes("AUTH_OIDC_AUTHORITY=http://localhost:8081/realms/modular-monolith"));
    assert.ok(oidcKeycloak.includes("AUTH_OIDC_AUDIENCE=modular-monolith-api"));
    assert.ok(oidcKeycloak.includes("AUTH_OIDC_REQUIRE_HTTPS=false"));
    assert.ok(oidcKeycloak.includes("KEYCLOAK_PORT=8081"));
    assert.equal(oidcKeycloak.includes("CATALOG_UPSTREAM"), false);
    assert.equal(oidcKeycloak.includes("WEB_PORT="), false);

    for (const provider of OIDC_PROVIDERS.filter((p) => !p.localDocker)) {
      const envManual = buildEnvExample({
        projectName: "demo",
        mode: "reference",
        authMode: "oidc",
        oidcProvider: provider.id,
        includeUi: true,
      });
      assert.ok(envManual.includes("AUTH_MODE=Oidc"));
      assert.ok(envManual.includes(`AUTH_OIDC_AUTHORITY=${provider.authority}`));
      assert.ok(envManual.includes(`AUTH_OIDC_AUDIENCE=${provider.audience}`));
      assert.ok(envManual.includes("AUTH_OIDC_REQUIRE_HTTPS=true"));
      assert.equal(envManual.includes("KEYCLOAK_PORT="), false);
    }
  });

  it("buildSkeletonTraefikRoutes exposes users and system routers only", () => {
    const routes = buildSkeletonTraefikRoutes();
    assert.ok(routes.includes("users-router:"));
    assert.ok(routes.includes("system-router:"));
    assert.equal(routes.includes("catalog-router:"), false);
  });

  it("buildCiWorkflow generates valid workflows for all 6 runtimes with and without UI", () => {
    for (const rt of RUNTIMES) {
      const ciWithUi = buildCiWorkflow({ runtime: rt.id, includeUi: true });
      assert.ok(ciWithUi.includes(`Verify Modular Monolith (${rt.id})`));
      assert.ok(ciWithUi.includes("verify-web:"));
      assert.ok(ciWithUi.includes(rt.id === "dotnet" ? "src/Web" : "web"));

      const ciNoUi = buildCiWorkflow({ runtime: rt.id, includeUi: false });
      assert.equal(ciNoUi.includes("verify-web:"), false);
    }
  });

  it("selects the event bus transport in compose, .env.example and CI", () => {
    const base = { projectName: "acme", runtime: "go", includeUi: false };
    const inMemory = buildDockerCompose(base);
    assert.ok(inMemory.includes("EventBus__Transport: ${EVENTBUS_TRANSPORT:-InMemory}"));
    assert.equal(inMemory.includes("rabbitmq:4.2-management-alpine"), false);
    assert.equal(inMemory.includes("Channels"), false);

    const rabbit = buildDockerCompose({ ...base, eventBus: "rabbitmq" });
    assert.ok(rabbit.includes("EventBus__Transport: ${EVENTBUS_TRANSPORT:-RabbitMq}"));
    assert.ok(rabbit.includes("rabbitmq:4.2-management-alpine"));
    assert.ok(rabbit.includes("EventBus__RabbitMq__ConnectionString"));

    const env = buildEnvExample({ projectName: "acme", mode: "reference", authMode: "local-jwt", includeUi: false, eventBus: "rabbitmq" });
    assert.ok(env.includes("EVENTBUS_TRANSPORT=RabbitMq"));

    const ci = buildCiWorkflow({ runtime: "java", includeUi: false, eventBus: "rabbitmq" });
    assert.ok(ci.includes("postgres:18-alpine"));
    assert.ok(ci.includes("APP_TEST_EVENT_BUS"));
    assert.ok(ci.includes("./verify.sh"));
    const ciInMemory = buildCiWorkflow({ runtime: "java", includeUi: false });
    assert.equal(ciInMemory.includes("APP_TEST_EVENT_BUS"), false);
  });

  it("buildAgentsMd, buildDomainBriefMd, and buildProjectReadme tailor output per runtime/mode/UI", () => {
    const dotnetRt = RUNTIMES.find((r) => r.id === "dotnet");
    const rustRt = RUNTIMES.find((r) => r.id === "rust");

    const agentsDotnetRef = buildAgentsMd({
      projectName: "acme",
      runtimeDescriptor: dotnetRt,
      mode: "reference",
      includeUi: true,
    });
    assert.equal(agentsDotnetRef.includes("polyglot-adapters.md"), false);
    assert.ok(agentsDotnetRef.includes("frontend-feature/SKILL.md"));
    assert.ok(agentsDotnetRef.includes("**Catalog**"));

    const agentsRustSkel = buildAgentsMd({
      projectName: "acme",
      runtimeDescriptor: rustRt,
      mode: "skeleton",
      includeUi: false,
    });
    assert.ok(agentsRustSkel.includes("polyglot-adapters.md"));
    assert.equal(agentsRustSkel.includes("frontend-feature/SKILL.md"), false);
    assert.ok(agentsRustSkel.includes("DOMAIN_BRIEF.md"));

    const brief = buildDomainBriefMd({ projectName: "acme", runtimeDescriptor: rustRt });
    assert.ok(brief.includes("# acme"));
    assert.ok(brief.includes(rustRt.channel));

    const readmeSkel = buildProjectReadme({
      projectName: "acme",
      runtimeDescriptor: rustRt,
      mode: "skeleton",
      includeUi: false,
    });
    assert.ok(readmeSkel.includes("DOMAIN_BRIEF.md"));
    assert.equal(readmeSkel.includes("Operations Console"), false);

    const readmeRef = buildProjectReadme({
      projectName: "acme",
      runtimeDescriptor: dotnetRt,
      mode: "reference",
      includeUi: true,
    });
    assert.ok(readmeRef.includes("Operations Console"));
    assert.ok(readmeRef.includes("Re-Targeting to Your Own Domain"));

    const readmeKeycloak = buildProjectReadme({
      projectName: "acme",
      runtimeDescriptor: dotnetRt,
      mode: "reference",
      includeUi: true,
      authMode: "oidc",
      oidcProvider: "keycloak",
    });
    assert.ok(readmeKeycloak.includes("Keycloak OIDC Identity Provider"));
    assert.ok(readmeKeycloak.includes("infra/keycloak/modular-monolith-realm.json"));
    assert.ok(readmeKeycloak.includes("authorization code and PKCE"));
    assert.ok(readmeKeycloak.includes("starts as a Customer"));

    const readmeClerk = buildProjectReadme({
      projectName: "acme",
      runtimeDescriptor: dotnetRt,
      mode: "reference",
      includeUi: false,
      authMode: "oidc",
      oidcProvider: "clerk",
    });
    assert.ok(readmeClerk.includes("Manual OIDC Setup (Clerk)"));
    assert.equal(readmeClerk.includes("Keycloak OIDC Identity Provider"), false);
  });

  it("buildDotnetRootVerifyPs1 and buildDotnetRootVerifySh toggle web build blocks", () => {
    assert.ok(buildDotnetRootVerifyPs1({ includeUi: true }).includes("src/Web/package.json"));
    assert.equal(buildDotnetRootVerifyPs1({ includeUi: false }).includes("src/Web/package.json"), false);
    assert.ok(buildDotnetRootVerifySh({ includeUi: true }).includes("src/Web/package.json"));
    assert.equal(buildDotnetRootVerifySh({ includeUi: false }).includes("src/Web/package.json"), false);
  });
});
