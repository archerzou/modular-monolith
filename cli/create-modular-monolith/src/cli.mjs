import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  EVENT_BUS_IDS,
  OIDC_PROVIDERS,
  OIDC_PROVIDER_IDS,
  RUNTIMES,
  RUNTIME_IDS,
  createPalette,
  getOidcProviderDescriptor,
  getRuntimeDescriptor,
  renderBanner,
  supportsColor,
} from "./banner.mjs";
import { confirmPrompt, selectPrompt, textPrompt } from "./prompts.mjs";
import { scaffoldProject } from "./scaffold.mjs";

const PKG_JSON_PATH = fileURLToPath(new URL("../package.json", import.meta.url));

export function parseCliArgs(argv) {
  const opts = {
    targetDir: null,
    runtime: null,
    mode: null,
    authMode: null,
    oidcProvider: null,
    includeUi: null,
    eventBus: null,
    initGit: true,
    yes: false,
    help: false,
    version: false,
    fromLocal: null,
    repo: undefined,
    ref: undefined,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const readVal = () => {
      if (arg.includes("=")) {
        return arg.slice(arg.indexOf("=") + 1);
      }
      i += 1;
      if (i >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[i];
    };

    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "-v" || arg === "--version") {
      opts.version = true;
    } else if (arg === "-y" || arg === "--yes") {
      opts.yes = true;
    } else if (arg === "--runtime" || arg.startsWith("--runtime=") || arg === "-r") {
      opts.runtime = readVal();
    } else if (
      arg === "--mode" ||
      arg.startsWith("--mode=") ||
      arg === "--template" ||
      arg.startsWith("--template=") ||
      arg === "-m"
    ) {
      const val = readVal().toLowerCase();
      opts.mode = val === "greenfield" || val === "starter" ? "skeleton" : val;
    } else if (arg === "--skeleton") {
      opts.mode = "skeleton";
    } else if (arg === "--auth" || arg.startsWith("--auth=")) {
      opts.authMode = readVal().toLowerCase();
    } else if (
      arg === "--oidc-provider" ||
      arg.startsWith("--oidc-provider=") ||
      arg === "--idp" ||
      arg.startsWith("--idp=")
    ) {
      opts.oidcProvider = readVal().toLowerCase();
    } else if (arg === "--event-bus" || arg.startsWith("--event-bus=")) {
      opts.eventBus = readVal().toLowerCase();
    } else if (arg === "--no-ui") {
      opts.includeUi = false;
    } else if (arg === "--ui") {
      opts.includeUi = true;
    } else if (arg === "--no-git") {
      opts.initGit = false;
    } else if (arg === "--from-local" || arg.startsWith("--from-local=")) {
      opts.fromLocal = readVal();
    } else if (arg === "--repo" || arg.startsWith("--repo=")) {
      opts.repo = readVal();
    } else if (arg === "--ref" || arg.startsWith("--ref=")) {
      opts.ref = readVal();
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option '${arg}'. Run with --help for usage.`);
    } else if (!opts.targetDir) {
      opts.targetDir = arg;
    } else {
      throw new Error(`Unexpected positional argument '${arg}'.`);
    }
  }

  return opts;
}

export function renderHelp({ color = false } = {}) {
  const banner = renderBanner({ color });
  return `${banner}
Usage:
  npx create-modular-monolith@latest [project-directory] [options]
  npm create modular-monolith@latest [project-directory] -- [options]

Options:
  -r, --runtime <lang>     Backend runtime: ${RUNTIME_IDS.join(" | ")}
  -m, --mode <mode>        'reference' (5-module reference app) or 'skeleton' (Users-only greenfield)
      --skeleton           Shorthand for --mode skeleton
      --auth <mode>        'local-jwt' (default) or 'oidc' (Keycloak local Docker or external IdP)
      --oidc-provider <p>  OIDC IdP: ${OIDC_PROVIDER_IDS.join(" | ")} (keycloak runs locally in Docker)
      --event-bus <bus>    Event bus transport: ${EVENT_BUS_IDS.join(" | ")} (default in-memory)
      --ui / --no-ui       Include or omit the React 19 + TailwindCSS v4 operations console
      --no-git             Skip initializing a git repository
  -y, --yes                Accept defaults without interactive prompts
  -v, --version            Print CLI version
  -h, --help               Show this help message

Examples:
  npx create-modular-monolith@latest
  npx create-modular-monolith@latest acme-platform --runtime rust
  npx create-modular-monolith@latest acme-platform --runtime dotnet --mode skeleton
  npx create-modular-monolith@latest acme-platform --runtime go --auth oidc --oidc-provider keycloak
  npx create-modular-monolith@latest acme-platform --runtime go --auth oidc --oidc-provider clerk --no-ui
  npx create-modular-monolith@latest acme-platform --runtime java --event-bus rabbitmq
`;
}

export async function runCli(argv, { input = process.stdin, output = process.stdout, env = process.env } = {}) {
  const useColor = supportsColor(output, env);
  const c = createPalette(useColor);
  const parsed = parseCliArgs(argv);

  if (parsed.version) {
    const pkg = JSON.parse(fs.readFileSync(PKG_JSON_PATH, "utf8"));
    output.write(`${pkg.version}\n`);
    return;
  }

  if (parsed.help) {
    output.write(renderHelp({ color: useColor }));
    return;
  }

  output.write(renderBanner({ color: useColor }));
  output.write(
    `  ${c.dim("6 Runtimes · PostgreSQL 18 · Traefik · Grafana · OpenTelemetry · AI Agent Skills")}\n\n`,
  );

  const interactive = Boolean(input.isTTY && output.isTTY && !parsed.yes);

  let targetDir = parsed.targetDir;
  if (!targetDir) {
    if (interactive) {
      targetDir = await textPrompt({
        message: "Where should we create your Modular Monolith?",
        defaultValue: "my-modular-monolith",
        input,
        output,
        color: c,
      });
    } else {
      targetDir = "my-modular-monolith";
    }
  }

  let runtimeId = parsed.runtime;
  if (!runtimeId) {
    if (interactive) {
      runtimeId = await selectPrompt({
        message: "Choose your implementation runtime",
        options: RUNTIMES.map((rt) => ({
          value: rt.id,
          label: rt.label,
          hint: rt.stack,
        })),
        initialIndex: 0,
        input,
        output,
        color: c,
      });
    } else {
      runtimeId = "dotnet";
    }
  }

  const runtimeDescriptor = getRuntimeDescriptor(runtimeId);
  if (!runtimeDescriptor) {
    throw new Error(
      `Unsupported runtime '${runtimeId}'. Choose one of: ${RUNTIME_IDS.join(", ")}`,
    );
  }

  let mode = parsed.mode;
  if (!mode) {
    if (interactive) {
      mode = await selectPrompt({
        message: "Select starting blueprint",
        options: [
          {
            value: "reference",
            label: "Full Reference App (5 Modules)",
            hint: "Users, Catalog, Inventory, Orders, Shipments + live sagas",
          },
          {
            value: "skeleton",
            label: "Clean Greenfield Skeleton",
            hint: "Users RBAC + Outbox/Channel Bus + Guardrails + DOMAIN_BRIEF.md",
          },
        ],
        initialIndex: 0,
        input,
        output,
        color: c,
      });
    } else {
      mode = "reference";
    }
  }

  let authMode = parsed.authMode;
  if (!authMode && parsed.oidcProvider) {
    authMode = "oidc";
  }
  if (!authMode) {
    if (interactive) {
      authMode = await selectPrompt({
        message: "Authentication mode",
        options: [
          {
            value: "local-jwt",
            label: "Local JWT (Zero external dependencies)",
            hint: "Argon2id + HS512 JWT + In-App RBAC",
          },
          {
            value: "oidc",
            label: "External OIDC Provider",
            hint: "Keycloak (local Docker) or Clerk, Auth0, Entra ID, Cognito, WorkOS, Supabase, Zitadel",
          },
        ],
        initialIndex: 0,
        input,
        output,
        color: c,
      });
    } else {
      authMode = "local-jwt";
    }
  }

  let oidcProvider = parsed.oidcProvider;
  if (authMode !== "oidc" && oidcProvider) {
    throw new Error("--oidc-provider can only be used when --auth is 'oidc'.");
  }
  let oidcProviderDescriptor = null;
  if (authMode === "oidc") {
    if (!oidcProvider) {
      if (interactive) {
        oidcProvider = await selectPrompt({
          message: "Select OIDC Identity Provider",
          options: OIDC_PROVIDERS.map((p) => ({
            value: p.id,
            label: p.label,
            hint: p.hint,
          })),
          initialIndex: 0,
          input,
          output,
          color: c,
        });
      } else {
        oidcProvider = "keycloak";
      }
    }
    oidcProviderDescriptor = getOidcProviderDescriptor(oidcProvider);
    if (!oidcProviderDescriptor) {
      throw new Error(
        `Unsupported OIDC provider '${oidcProvider}'. Choose one of: ${OIDC_PROVIDER_IDS.join(", ")}`,
      );
    }
  }

  let eventBus = parsed.eventBus;
  if (!eventBus) {
    if (interactive) {
      eventBus = await selectPrompt({
        message: "Event bus transport",
        options: [
          {
            value: "in-memory",
            label: "In-memory (bounded channels)",
            hint: "No extra infrastructure; events stay in the process",
          },
          {
            value: "rabbitmq",
            label: "RabbitMQ",
            hint: "Durable broker with per-subscription queues and dead-letter queues",
          },
        ],
        initialIndex: 0,
        input,
        output,
        color: c,
      });
    } else {
      eventBus = "in-memory";
    }
  }
  if (!EVENT_BUS_IDS.includes(eventBus)) {
    throw new Error(`Unsupported event bus '${eventBus}'. Choose one of: ${EVENT_BUS_IDS.join(", ")}`);
  }

  let includeUi = parsed.includeUi;
  if (includeUi === null) {
    const defaultUi = mode === "reference";
    if (interactive) {
      includeUi = await confirmPrompt({
        message: "Include React 19 + TailwindCSS v4 Operations UI?",
        defaultValue: defaultUi,
        input,
        output,
        color: c,
      });
    } else {
      includeUi = defaultUi;
    }
  }

  const projectName = path.basename(path.resolve(targetDir));

  output.write("\n");
  const result = await scaffoldProject({
    targetDir,
    projectName,
    runtime: runtimeDescriptor.id,
    mode,
    authMode,
    oidcProvider: oidcProviderDescriptor?.id ?? null,
    includeUi,
    eventBus,
    initGit: parsed.initGit,
    fromLocal: parsed.fromLocal,
    repo: parsed.repo,
    ref: parsed.ref,
    onStep: (msg) => {
      output.write(`  ${c.sage("▸")} ${msg}\n`);
    },
  });

  const relDir = path.relative(process.cwd(), result.targetDir) || ".";
  const verifyScript = process.platform === "win32" ? ".\\verify.ps1" : "./verify.sh";

  output.write(
    `\n  ${c.green("✔")} ${c.bold(`Scaffolded ${projectName}`)} ${c.dim(`(${runtimeDescriptor.label} · ${mode} mode · ${eventBus} event bus)`)}\n\n`,
  );
  output.write(`  ${c.amber("Next steps:")}\n`);
  if (relDir !== ".") {
    output.write(`    ${c.cream(`cd ${relDir}`)}\n`);
  }
  output.write(`    ${c.cream(verifyScript)}                          ${c.dim("# Run zero-warning build + architecture & SQL guardrails")}\n`);
  output.write(`    ${c.cream("cp .env.example .env && docker compose up -d --build")}\n\n`);

  output.write(`  ${c.amber("Endpoints once running:")}\n`);
  if (includeUi) {
    output.write(`    ${c.mint("UI Console")}      http://localhost:3000\n`);
  }
  output.write(`    ${c.mint("Traefik Edge")}    http://localhost:5000  ${c.dim("(/health, /ready, /openapi/v1.json)")}\n`);
  if (oidcProviderDescriptor?.localDocker) {
    output.write(
      `    ${c.mint("Keycloak OIDC")}   http://localhost:8081  ${c.dim("(realm: modular-monolith · admin/admin · demo users pre-seeded)")}\n`,
    );
  }
  output.write(`    ${c.mint("Grafana OTel")}    http://localhost:3001  ${c.dim("(Tempo traces, Loki logs, Prometheus + .mcp.json)")}\n\n`);
  if (oidcProviderDescriptor && !oidcProviderDescriptor.localDocker) {
    output.write(
      `  ${c.amber("Manual OIDC setup:")} Configure ${c.bold(oidcProviderDescriptor.shortLabel)} in ${c.cream(".env")} ${c.dim("(see .agents/skills/configure-auth-idp/SKILL.md)")}\n\n`,
    );
  }

  output.write(`  ${c.amber("Ready for any AI coding agent")} ${c.dim("(AGENTS.md + CLAUDE.md + .mcp.json + .agents/skills/)")}:\n`);
  if (mode === "skeleton") {
    output.write(
      `    ${c.sage('"Adapt this modular monolith to DOMAIN_BRIEF.md using the domain-adaptation skill."')}\n\n`,
    );
  } else {
    output.write(
      `    ${c.sage('"Use the domain-adaptation skill to re-target this modular monolith to my domain."')}\n\n`,
    );
  }
}
