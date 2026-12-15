export const EVENT_BUS_IDS = ["in-memory", "rabbitmq"];

export const RUNTIMES = [
  {
    id: "dotnet",
    label: ".NET",
    stack: ".NET 11 (C# 15) · ASP.NET Core Minimal API · EF Core 11 + Dapper",
    channel: "System.Threading.Channels",
    guardrail: "NetArchTest + Roslyn/SonarAnalyzer (0 warnings)",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
  {
    id: "rust",
    label: "Rust",
    stack: "Multi-Crate Cargo Workspace · Axum 0.8 · SQLx Postgres",
    channel: "tokio::sync::mpsc::channel",
    guardrail: "crates/architecture-tests + cargo clippy -D warnings",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
  {
    id: "go",
    label: "Go",
    stack: "Go 1.27 · internal/modules/* · net/http ServeMux · jackc/pgx v5",
    channel: "Buffered chan Envelope",
    guardrail: "go/ast boundary & SQL scanner + go vet",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
  {
    id: "typescript",
    label: "TypeScript",
    stack: "Node 26 LTS · TypeScript 7 · Hono · pg Pool",
    channel: "BoundedAsyncChannel<Envelope>",
    guardrail: "ts.createSourceFile AST/SQL scanner + tsc --strict",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
  {
    id: "python",
    label: "Python",
    stack: "Python 3.15 · FastAPI + Uvicorn · psycopg v3 AsyncConnectionPool",
    channel: "asyncio.Queue(maxsize)",
    guardrail: "Python ast import/SQL scanner + ruff check",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
  {
    id: "java",
    label: "Java",
    stack: "Java 27 · Spring Boot 4.2 · Virtual Threads · JdbcTemplate",
    channel: "LinkedBlockingQueue<Envelope>",
    guardrail: "ArchUnit + SQL scanner + javac -Werror",
    verifyCmd: "./verify.ps1",
    verifySh: "./verify.sh",
  },
];

export const RUNTIME_IDS = RUNTIMES.map((r) => r.id);

export const OIDC_PROVIDERS = [
  {
    id: "keycloak",
    label: "Keycloak (Local Docker — ready to run)",
    shortLabel: "Keycloak",
    hint: "Pre-wired container + modular-monolith realm JSON + demo users (http://localhost:8081)",
    localDocker: true,
    authority: "http://localhost:8081/realms/modular-monolith",
    audience: "modular-monolith-api",
    requireHttps: false,
  },
  {
    id: "clerk",
    label: "Clerk (Manual setup)",
    shortLabel: "Clerk",
    hint: "Configure Clerk Frontend API issuer & audience in .env",
    localDocker: false,
    authority: "https://<your-clerk-frontend-api>.clerk.accounts.dev",
    audience: "modular-monolith-api",
    requireHttps: true,
  },
  {
    id: "auth0",
    label: "Auth0 (Manual setup)",
    shortLabel: "Auth0",
    hint: "Configure Auth0 tenant domain & API identifier in .env",
    localDocker: false,
    authority: "https://<your-tenant>.us.auth0.com/",
    audience: "https://api.example.com",
    requireHttps: true,
  },
  {
    id: "entra",
    label: "Microsoft Entra ID (Manual setup)",
    shortLabel: "Microsoft Entra ID",
    hint: "Configure Azure AD v2.0 tenant issuer & api://<client-id> in .env",
    localDocker: false,
    authority: "https://login.microsoftonline.com/<tenant-id>/v2.0",
    audience: "api://<client-id>",
    requireHttps: true,
  },
  {
    id: "cognito",
    label: "AWS Cognito (Manual setup)",
    shortLabel: "AWS Cognito",
    hint: "Configure Cognito user pool issuer & app client ID in .env",
    localDocker: false,
    authority: "https://cognito-idp.<region>.amazonaws.com/<user-pool-id>",
    audience: "<app-client-id>",
    requireHttps: true,
  },
  {
    id: "workos",
    label: "WorkOS (Manual setup)",
    shortLabel: "WorkOS",
    hint: "Configure WorkOS AuthKit issuer & client ID in .env",
    localDocker: false,
    authority: "https://<your-authkit-domain>.authkit.app",
    audience: "<workos-client-id>",
    requireHttps: true,
  },
  {
    id: "supabase",
    label: "Supabase Auth (Manual setup)",
    shortLabel: "Supabase Auth",
    hint: "Configure Supabase /auth/v1 issuer & authenticated audience in .env",
    localDocker: false,
    authority: "https://<project-ref>.supabase.co/auth/v1",
    audience: "authenticated",
    requireHttps: true,
  },
  {
    id: "zitadel",
    label: "Zitadel (Manual setup)",
    shortLabel: "Zitadel",
    hint: "Configure Zitadel instance issuer & project client ID in .env",
    localDocker: false,
    authority: "https://<your-instance>.zitadel.cloud",
    audience: "<project-client-id>",
    requireHttps: true,
  },
];

export const OIDC_PROVIDER_IDS = OIDC_PROVIDERS.map((p) => p.id);

export function getOidcProviderDescriptor(id) {
  const normalized = String(id ?? "").trim().toLowerCase();
  const aliases = {
    "local-keycloak": "keycloak",
    "keycloak-local": "keycloak",
    azure: "entra",
    "azure-ad": "entra",
    "entra-id": "entra",
    "microsoft-entra": "entra",
    "microsoft-entra-id": "entra",
    "aws-cognito": "cognito",
    "supabase-auth": "supabase",
  };
  const target = aliases[normalized] ?? normalized;
  return OIDC_PROVIDERS.find((p) => p.id === target) ?? null;
}

export function getRuntimeDescriptor(id) {
  const normalized = String(id ?? "").trim().toLowerCase();
  const aliases = {
    csharp: "dotnet",
    "c#": "dotnet",
    net: "dotnet",
    ".net": "dotnet",
    golang: "go",
    ts: "typescript",
    node: "typescript",
    py: "python",
    jvm: "java",
  };
  const target = aliases[normalized] ?? normalized;
  return RUNTIMES.find((r) => r.id === target) ?? null;
}

export function supportsColor(stream = process.stdout, env = process.env) {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") {
    return true;
  }
  return Boolean(stream && stream.isTTY);
}

export function createPalette(enabled) {
  if (!enabled) {
    const id = (s) => String(s);
    return {
      bold: id,
      dim: id,
      amber: id,
      sage: id,
      mint: id,
      cream: id,
      cyan: id,
      green: id,
    };
  }
  const wrap = (open, close = "\x1b[0m") => (s) => `${open}${s}${close}`;
  return {
    bold: wrap("\x1b[1m"),
    dim: wrap("\x1b[2m"),
    amber: wrap("\x1b[38;5;222m"),
    sage: wrap("\x1b[38;5;151m"),
    mint: wrap("\x1b[38;5;115m"),
    cream: wrap("\x1b[1;97m"),
    cyan: wrap("\x1b[36m"),
    green: wrap("\x1b[32m"),
  };
}

const WORDMARK = [
  "█▄ ▄█ ▄▀▀▄ █▀▀▄ █  █ █    ▄▀▀▄ █▀▀▄",
  "█ ▀ █ █  █ █  █ █  █ █    █▄▄█ █▄▄▀",
  "█   █ ▀▄▄▀ █▄▄▀ ▀▄▄▀ █▄▄▄ █  █ █  █",
  "█▄ ▄█ ▄▀▀▄ █▄ █ ▄▀▀▄ █    ▀█▀ ▀▀█▀▀ █  █",
  "█ ▀ █ █  █ █ ▀█ █  █ █     █    █   █▄▄█",
  "█   █ ▀▄▄▀ █  █ ▀▄▄▀ █▄▄▄ ▄█▄   █   █  █",
];

const TAGLINE = "SOFTWARE FACTORY · .NET · RUST · GO · TS · PYTHON · JAVA";

// One definition of the art: the plain lines are the coloured ones rendered without colour.
function bannerLines(c) {
  return [
    `     ${c.cream("▄▄█▄▄")}       ${c.cream(WORDMARK[0])}`,
    `  ${c.sage("▄")}${c.cream("▀▀█████▀▀")}${c.mint("▄")}    ${c.cream(WORDMARK[1])}`,
    `  ${c.sage("███▄▄")}${c.amber("●")}${c.mint("▄▄███")}    ${c.cream(WORDMARK[2])}`,
    `  ${c.sage("▀████")} ${c.mint("████▀")}    ${c.sage(WORDMARK[3])}`,
    `     ${c.sage("▀▀")} ${c.mint("▀▀")}       ${c.sage(WORDMARK[4])}`,
    `                 ${c.sage(WORDMARK[5])}`,
    `                 ${c.mint(TAGLINE)}`,
  ];
}

export const PLAIN_ASCII_LINES = bannerLines(createPalette(false));

export function renderBanner({ color = supportsColor() } = {}) {
  return `\n${bannerLines(createPalette(color)).join("\n")}\n`;
}
