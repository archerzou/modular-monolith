import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EVENT_BUS_IDS, OIDC_PROVIDER_IDS, getOidcProviderDescriptor, getRuntimeDescriptor } from "./banner.mjs";
import { applySkeletonMode } from "./skeletons.mjs";
import { copyCleanDirectory, extractTarGzBuffer, fetchBuffer } from "./tarball.mjs";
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
} from "./templates.mjs";

const DEFAULT_REPO = "m-jovanovic/modular-monolith";
function templateCommit() {
  const stamp = new URL("./template-revision.txt", import.meta.url);
  const revision = fs.existsSync(stamp)
    ? fs.readFileSync(stamp, "utf8").trim()
    : execFileSync("git", ["rev-parse", "HEAD"], { cwd: new URL(".", import.meta.url), encoding: "utf8" }).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid template revision");
  return revision;
}

const CORE_SKILLS = [
  "domain-adaptation",
  "scaffold-module",
  "add-vertical-slice",
  "cross-module-messaging",
  "configure-auth-idp",
  "database-migrations",
  "verify-architecture",
  "observe-telemetry",
];

function promoteSingleRuntimeDockerfile(rawDockerfile, runtime) {
  switch (runtime) {
    case "rust":
      return rawDockerfile
        .replaceAll("/src/runtimes/rust", "/src")
        .replaceAll("COPY runtimes/rust/", "COPY ");
    case "go":
      return rawDockerfile
        .replace("COPY runtimes/go/go.mod runtimes/go/go.sum* ./runtimes/go/", "COPY go.mod go.sum* ./")
        .replace("WORKDIR /src/runtimes/go\n", "")
        .replace("WORKDIR /src/runtimes/go\r\n", "")
        .replace("COPY runtimes/go/ ./", "COPY . ./");
    case "typescript":
      return rawDockerfile
        .split(/\r?\n/)
        .filter((line) => !line.includes("runtimes/typescript/Dockerfile") && !line.startsWith("# Build context"))
        .join("\n")
        .replaceAll("runtimes/typescript/", "");
    case "python":
      return rawDockerfile.replaceAll("COPY runtimes/python/", "COPY ");
    case "java":
      return rawDockerfile.replaceAll("COPY runtimes/java/", "COPY ");
    default:
      return rawDockerfile;
  }
}

function buildDotnetReferenceSlnx() {
  return `<Solution>
  <Folder Name="/src/">
    <Project Path="src/Api/ModularMonolith.Api.csproj" />
    <Project Path="src/Common/ModularMonolith.Common/ModularMonolith.Common.csproj" />
  </Folder>
  <Folder Name="/Tests/">
    <Project Path="tests/ModularMonolith.ArchitectureTests/ModularMonolith.ArchitectureTests.csproj" />
    <Project Path="tests/ModularMonolith.UnitTests/ModularMonolith.UnitTests.csproj" />
    <Project Path="tests/ModularMonolith.IntegrationTests/ModularMonolith.IntegrationTests.csproj" />
  </Folder>
</Solution>
`;
}

function buildDockerignore(runtime) {
  const lines = [
    "**/.git",
    "**/.github",
    "**/.vs",
    "**/.vscode",
    "**/.idea",
    "**/bin",
    "**/obj",
    "**/target",
    "**/node_modules",
    "**/dist",
    "**/__pycache__",
    "**/.venv",
    "**/.pytest_cache",
    "**/TestResults",
    ".env",
    ".env.*",
    "!.env.example",
    "docs/",
    "web/",
    ".agents/",
    ".mcp.json",
    "*.md",
  ];
  if (runtime === "dotnet") {
    lines.push("tests/", "src/Web/");
  }
  return `${lines.join("\n")}\n`;
}

function buildGitignore() {
  return `# Build & Package Artifacts
bin/
obj/
target/
dist/
node_modules/
__pycache__/
.venv/
.pytest_cache/
TestResults/

# Secrets & Local Overrides
.env
.env.*
!.env.example

# IDE / OS
.vs/
.vscode/
.idea/
.DS_Store
Thumbs.db
`;
}

export function projectSlug(projectName) {
  return (
    projectName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "modular-monolith"
  );
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "target") continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(p, out);
    else out.push(p);
  }
  return out;
}

function replaceInFile(filePath, from, to, { required = true } = {}) {
  const text = fs.readFileSync(filePath, "utf8");
  if (!text.includes(from)) {
    if (required) {
      throw new Error(`Project naming failed: '${from}' was not found in '${filePath}'. Update src/scaffold.mjs.`);
    }
    return;
  }
  fs.writeFileSync(filePath, text.replaceAll(from, to), "utf8");
}

/** Gives the generated project the chosen name instead of the template's package and module names. */
function applyProjectIdentity(root, runtime, projectName) {
  const slug = projectSlug(projectName);
  switch (runtime) {
    case "go": {
      const templateModule = "github.com/m-jovanovic/modular-monolith/runtimes/go";
      replaceInFile(path.join(root, "go.mod"), `module ${templateModule}`, `module ${slug}`);
      for (const file of walkFiles(root).filter((f) => /\.(go|sh|ps1|md|ya?ml)$|Dockerfile$/.test(f))) {
        replaceInFile(file, templateModule, slug, { required: false });
      }
      break;
    }
    case "typescript":
      replaceInFile(path.join(root, "package.json"), '"name": "@modular-monolith/runtime-typescript"', `"name": "${slug}"`);
      if (fs.existsSync(path.join(root, "package-lock.json"))) {
        replaceInFile(path.join(root, "package-lock.json"), '"name": "@modular-monolith/runtime-typescript"', `"name": "${slug}"`);
      }
      break;
    case "python":
      replaceInFile(path.join(root, "pyproject.toml"), 'name = "modular-monolith-python"', `name = "${slug}"`);
      break;
    case "java":
      replaceInFile(path.join(root, "pom.xml"), "<artifactId>modular-monolith</artifactId>", `<artifactId>${slug}</artifactId>`);
      replaceInFile(path.join(root, "pom.xml"), "<name>Modular Monolith (Java 27)</name>", `<name>${projectName}</name>`);
      break;
    default:
      // .NET and Rust keep their solution/crate names; the project name appears in compose, docs and telemetry.
      break;
  }
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
}

export async function scaffoldProject({
  targetDir,
  projectName,
  runtime,
  mode = "reference",
  authMode = "local-jwt",
  oidcProvider = null,
  includeUi = true,
  eventBus = "in-memory",
  initGit = true,
  fromLocal = null,
  repo = DEFAULT_REPO,
  ref,
  onStep = () => {},
}) {
  const runtimeDescriptor = getRuntimeDescriptor(runtime);
  if (!runtimeDescriptor) {
    throw new Error(`Unknown runtime '${runtime}'. Expected dotnet, rust, go, typescript, python, or java.`);
  }
  if (mode !== "reference" && mode !== "skeleton") {
    throw new Error(`Unknown mode '${mode}'. Expected 'reference' or 'skeleton'.`);
  }
  if (!EVENT_BUS_IDS.includes(eventBus)) {
    throw new Error(`Unknown event bus '${eventBus}'. Expected one of: ${EVENT_BUS_IDS.join(", ")}.`);
  }
  if (authMode !== "local-jwt" && authMode !== "oidc") {
    throw new Error(`Unknown auth mode '${authMode}'. Expected 'local-jwt' or 'oidc'.`);
  }
  let oidcProviderDescriptor = null;
  if (authMode === "oidc") {
    oidcProviderDescriptor = getOidcProviderDescriptor(oidcProvider ?? "keycloak");
    if (!oidcProviderDescriptor) {
      throw new Error(
        `Unknown OIDC provider '${oidcProvider}'. Expected one of: ${OIDC_PROVIDER_IDS.join(", ")}.`,
      );
    }
  } else if (oidcProvider) {
    throw new Error("oidcProvider can only be specified when authMode is 'oidc'.");
  }

  const absTarget = path.resolve(targetDir);
  if (fs.existsSync(absTarget)) {
    const existing = fs.readdirSync(absTarget);
    if (existing.length > 0) {
      throw new Error(`Target directory '${absTarget}' already exists and is not empty.`);
    }
  }

  let tempStageDir = null;
  let sourceRoot = null;

  try {
    if (fromLocal) {
      sourceRoot = path.resolve(fromLocal);
      if (!fs.existsSync(path.join(sourceRoot, "runtimes"))) {
        throw new Error(`Invalid --from-local repository root: '${sourceRoot}'`);
      }
      onStep(`Using local template repository (${sourceRoot})`);
    } else {
      const revision = ref ?? templateCommit();
      const archiveUrl = `https://codeload.github.com/${repo}/tar.gz/${encodeURIComponent(revision)}`;
      onStep(`Downloading Modular Monolith template (${repo}@${revision})...`);
      const gzBuf = await fetchBuffer(archiveUrl);
      tempStageDir = fs.mkdtempSync(path.join(os.tmpdir(), "create-modular-monolith-"));
      extractTarGzBuffer(gzBuf, tempStageDir, { stripComponents: 1 });
      sourceRoot = tempStageDir;
    }

    fs.mkdirSync(absTarget, { recursive: true });

    onStep(`Promoting ${runtimeDescriptor.label} runtime to project root...`);
    if (runtimeDescriptor.id === "dotnet") {
      for (const topFile of ["global.json", "Directory.Build.props", "Directory.Packages.props", ".editorconfig"]) {
        const src = path.join(sourceRoot, topFile);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(absTarget, topFile));
        }
      }
      copyCleanDirectory(path.join(sourceRoot, "src", "Api"), path.join(absTarget, "src", "Api"));
      copyCleanDirectory(path.join(sourceRoot, "src", "Common"), path.join(absTarget, "src", "Common"));
      copyCleanDirectory(
        path.join(sourceRoot, "tests", "ModularMonolith.ArchitectureTests"),
        path.join(absTarget, "tests", "ModularMonolith.ArchitectureTests"),
      );
      copyCleanDirectory(
        path.join(sourceRoot, "tests", "ModularMonolith.UnitTests"),
        path.join(absTarget, "tests", "ModularMonolith.UnitTests"),
      );
      copyCleanDirectory(
        path.join(sourceRoot, "tests", "ModularMonolith.IntegrationTests"),
        path.join(absTarget, "tests", "ModularMonolith.IntegrationTests"),
      );

      fs.copyFileSync(
        path.join(sourceRoot, "runtimes", "dotnet", "Dockerfile"),
        path.join(absTarget, "Dockerfile"),
      );
      fs.writeFileSync(path.join(absTarget, "ModularMonolith.slnx"), buildDotnetReferenceSlnx(), "utf8");

      for (const scriptName of ["new-module.ps1", "new-module.sh"]) {
        const srcScript = path.join(sourceRoot, "scripts", scriptName);
        if (fs.existsSync(srcScript)) {
          writeExecutable(path.join(absTarget, "scripts", scriptName), fs.readFileSync(srcScript, "utf8"));
        }
      }

      const verifyPs1 = buildDotnetRootVerifyPs1({ includeUi });
      const verifySh = buildDotnetRootVerifySh({ includeUi });
      writeExecutable(path.join(absTarget, "verify.ps1"), verifyPs1);
      writeExecutable(path.join(absTarget, "verify.sh"), verifySh);
      writeExecutable(
        path.join(absTarget, "scripts", "verify.ps1"),
        '#!/usr/bin/env pwsh\n& "$PSScriptRoot/../verify.ps1" @args\nexit $LASTEXITCODE\n',
      );
      writeExecutable(
        path.join(absTarget, "scripts", "verify.sh"),
        '#!/usr/bin/env bash\nexec "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/verify.sh" "$@"\n',
      );

      if (includeUi) {
        copyCleanDirectory(path.join(sourceRoot, "src", "Web"), path.join(absTarget, "src", "Web"));
      }
    } else {
      const rtSource = path.join(sourceRoot, "runtimes", runtimeDescriptor.id);
      copyCleanDirectory(rtSource, absTarget);

      const dockerfilePath = path.join(absTarget, "Dockerfile");
      const rawDockerfile = fs.readFileSync(dockerfilePath, "utf8");
      fs.writeFileSync(
        dockerfilePath,
        promoteSingleRuntimeDockerfile(rawDockerfile, runtimeDescriptor.id),
        "utf8",
      );

      if (process.platform !== "win32" && fs.existsSync(path.join(absTarget, "verify.sh"))) {
        fs.chmodSync(path.join(absTarget, "verify.sh"), 0o755);
      }

      writeExecutable(
        path.join(absTarget, "scripts", "verify.ps1"),
        '#!/usr/bin/env pwsh\n& "$PSScriptRoot/../verify.ps1" @args\nexit $LASTEXITCODE\n',
      );
      writeExecutable(
        path.join(absTarget, "scripts", "verify.sh"),
        '#!/usr/bin/env bash\nexec "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/verify.sh" "$@"\n',
      );

      if (includeUi) {
        copyCleanDirectory(path.join(sourceRoot, "src", "Web"), path.join(absTarget, "web"));
      }
    }

    if (mode === "skeleton") {
      onStep("Stripping sample commerce modules for clean greenfield skeleton...");
      applySkeletonMode(absTarget, runtimeDescriptor.id);
    }

    applyProjectIdentity(absTarget, runtimeDescriptor.id, projectName);

    onStep("Configuring Traefik v3 gateway, Grafana OpenTelemetry LGTM, and universal AI agent files...");
    copyCleanDirectory(
      path.join(sourceRoot, "infra", "gateway"),
      path.join(absTarget, "infra", "gateway"),
    );
    if (mode === "skeleton") {
      fs.writeFileSync(
        path.join(absTarget, "infra", "gateway", "dynamic", "routes.yml"),
        buildSkeletonTraefikRoutes(),
        "utf8",
      );
    }

    if (oidcProviderDescriptor?.localDocker) {
      const srcKeycloak = path.join(sourceRoot, "infra", "keycloak");
      const dstKeycloak = path.join(absTarget, "infra", "keycloak");
      if (fs.existsSync(path.join(srcKeycloak, "modular-monolith-realm.json"))) {
        copyCleanDirectory(srcKeycloak, dstKeycloak);
      } else {
        fs.mkdirSync(dstKeycloak, { recursive: true });
        fs.writeFileSync(
          path.join(dstKeycloak, "modular-monolith-realm.json"),
          buildKeycloakRealmJson(),
          "utf8",
        );
      }
    }

    // Copy docs assets + architectural guides
    for (const docRel of [
      ["docs", "assets", "logo.svg"],
      ["docs", "assets", "banner.svg"],
      ["docs", "service-extraction-gateway.md"],
      ["docs", "pluggable-event-bus.md"],
      ["LICENSE"],
      [".mcp.json"],
    ]) {
      const srcFile = path.join(sourceRoot, ...docRel);
      if (fs.existsSync(srcFile)) {
        const dstFile = path.join(absTarget, ...docRel);
        fs.mkdirSync(path.dirname(dstFile), { recursive: true });
        fs.copyFileSync(srcFile, dstFile);
      }
    }

    // Copy composable Agent Skills
    const skillsToCopy = includeUi ? [...CORE_SKILLS, "frontend-feature"] : CORE_SKILLS;
    for (const skillName of skillsToCopy) {
      const srcSkill = path.join(sourceRoot, ".agents", "skills", skillName);
      if (fs.existsSync(srcSkill)) {
        copyCleanDirectory(srcSkill, path.join(absTarget, ".agents", "skills", skillName));
      }
    }
    if (runtimeDescriptor.id !== "dotnet") {
      const polyAdapter = path.join(sourceRoot, ".agents", "skills", "polyglot-adapters.md");
      if (fs.existsSync(polyAdapter)) {
        fs.mkdirSync(path.join(absTarget, ".agents", "skills"), { recursive: true });
        fs.copyFileSync(polyAdapter, path.join(absTarget, ".agents", "skills", "polyglot-adapters.md"));
      }
    }

    // Write tailored single-language Compose, .env.example, CI, AGENTS.md, CLAUDE.md, README.md
    fs.writeFileSync(
      path.join(absTarget, "docker-compose.yml"),
      buildDockerCompose({
        projectName,
        runtime: runtimeDescriptor.id,
        includeUi,
        authMode,
        oidcProvider: oidcProviderDescriptor?.id ?? null,
        eventBus,
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(absTarget, ".env.example"),
      buildEnvExample({
        projectName,
        mode,
        authMode,
        oidcProvider: oidcProviderDescriptor?.id ?? null,
        includeUi,
        eventBus,
      }),
      "utf8",
    );
    fs.writeFileSync(path.join(absTarget, ".dockerignore"), buildDockerignore(runtimeDescriptor.id), "utf8");
    fs.writeFileSync(path.join(absTarget, ".gitignore"), buildGitignore(), "utf8");

    fs.mkdirSync(path.join(absTarget, ".github", "workflows"), { recursive: true });
    fs.writeFileSync(
      path.join(absTarget, ".github", "workflows", "ci.yml"),
      buildCiWorkflow({ runtime: runtimeDescriptor.id, includeUi, eventBus }),
      "utf8",
    );

    fs.writeFileSync(
      path.join(absTarget, "AGENTS.md"),
      buildAgentsMd({ projectName, runtimeDescriptor, mode, includeUi }),
      "utf8",
    );
    fs.writeFileSync(path.join(absTarget, "CLAUDE.md"), "@AGENTS.md\n", "utf8");
    fs.writeFileSync(
      path.join(absTarget, "README.md"),
      buildProjectReadme({
        projectName,
        runtimeDescriptor,
        mode,
        includeUi,
        authMode,
        oidcProvider: oidcProviderDescriptor?.id ?? null,
        eventBus,
      }),
      "utf8",
    );

    if (mode === "skeleton") {
      fs.writeFileSync(
        path.join(absTarget, "DOMAIN_BRIEF.md"),
        buildDomainBriefMd({ projectName, runtimeDescriptor }),
        "utf8",
      );
    }

    let gitInitialized = false;
    if (initGit) {
      try {
        execFileSync("git", ["init", "-b", "main"], { cwd: absTarget, stdio: "ignore" });
        gitInitialized = true;
      } catch {
        // Ignore if git is not installed in container/minimal environment
      }
    }

    return {
      targetDir: absTarget,
      projectName,
      runtime: runtimeDescriptor,
      mode,
      authMode,
      oidcProvider: oidcProviderDescriptor?.id ?? null,
      includeUi,
      eventBus,
      gitInitialized,
    };
  } finally {
    if (tempStageDir && fs.existsSync(tempStageDir)) {
      fs.rmSync(tempStageDir, { recursive: true, force: true });
    }
  }
}
