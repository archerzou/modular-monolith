import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { after, describe, it, mock } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { parseCliArgs, renderHelp, runCli } from "../src/cli.mjs";
import { scaffoldProject } from "../src/scaffold.mjs";
import { applySkeletonMode } from "../src/skeletons.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(THIS_DIR, "..");
const BIN_PATH = path.join(CLI_ROOT, "bin", "create-modular-monolith.mjs");
const PKG_VERSION = JSON.parse(fs.readFileSync(path.join(CLI_ROOT, "package.json"), "utf8")).version;
const REPO_ROOT = path.resolve(CLI_ROOT, "..", "..");
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cmm-scaffold-test-"));

after(() => {
  if (fs.existsSync(TMP_ROOT)) {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  }
});

function createTarEntry(name, content) {
  const payload = Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
  header.write("0000644", 100, 8, "utf8");
  header.write(payload.length.toString(8).padStart(11, "0"), 124, 12, "utf8");
  header[156] = "0".charCodeAt(0);
  const paddedLen = Math.ceil(payload.length / 512) * 512;
  const paddedPayload = Buffer.alloc(paddedLen, 0);
  payload.copy(paddedPayload);
  return Buffer.concat([header, paddedPayload]);
}

function buildMinimalRemoteArchive() {
  const entries = [
    createTarEntry(
      "modular-monolith-main/runtimes/go/Dockerfile",
      "FROM golang:1.24\nWORKDIR /src/runtimes/go\nCOPY runtimes/go/go.mod runtimes/go/go.sum* ./runtimes/go/\nCOPY runtimes/go/ ./\n",
    ),
    createTarEntry(
      "modular-monolith-main/runtimes/go/go.mod",
      "module github.com/m-jovanovic/modular-monolith/runtimes/go\n\ngo 1.26.0\n",
    ),
    createTarEntry("modular-monolith-main/runtimes/go/verify.sh", "#!/usr/bin/env bash\necho ok\n"),
    createTarEntry("modular-monolith-main/runtimes/go/verify.ps1", "Write-Host ok\n"),
    createTarEntry("modular-monolith-main/infra/gateway/traefik.yml", "entryPoints:\n  web:\n"),
    createTarEntry("modular-monolith-main/infra/gateway/dynamic/routes.yml", "http:\n  routers: {}\n"),
    createTarEntry("modular-monolith-main/.agents/skills/domain-adaptation/SKILL.md", "# Skill\n"),
    createTarEntry("modular-monolith-main/.agents/skills/polyglot-adapters.md", "# Polyglot\n"),
    createTarEntry("modular-monolith-main/LICENSE", "MIT\n"),
  ];
  return zlib.gzipSync(Buffer.concat([...entries, Buffer.alloc(1024, 0)]));
}

describe("CLI argument parsing, help, and runCli flows", () => {
  it("parses all flags, short flags, equals syntax, and mode aliases", () => {
    const a = parseCliArgs([
      "my-dir",
      "-r",
      "go",
      "--mode=greenfield",
      "--auth=oidc",
      "--oidc-provider=keycloak",
      "--ui",
      "--from-local=/tmp/repo",
      "--repo=org/repo",
      "--ref=v2",
      "-h",
      "-v",
    ]);
    assert.equal(a.targetDir, "my-dir");
    assert.equal(a.runtime, "go");
    assert.equal(a.mode, "skeleton");
    assert.equal(a.authMode, "oidc");
    assert.equal(a.oidcProvider, "keycloak");
    assert.equal(a.includeUi, true);
    assert.equal(a.fromLocal, "/tmp/repo");
    assert.equal(a.repo, "org/repo");
    assert.equal(a.ref, "v2");
    assert.equal(a.help, true);
    assert.equal(a.version, true);

    const b = parseCliArgs([
      "--template",
      "starter",
      "--idp",
      "clerk",
      "--from-local",
      "/local",
      "--repo",
      "a/b",
      "--ref",
      "dev",
    ]);
    assert.equal(b.mode, "skeleton");
    assert.equal(b.oidcProvider, "clerk");
    assert.equal(b.fromLocal, "/local");
    assert.equal(b.repo, "a/b");
    assert.equal(b.ref, "dev");

    const c = parseCliArgs(["-m", "reference"]);
    assert.equal(c.mode, "reference");
  });

  it("throws descriptive errors on invalid CLI arguments", () => {
    assert.throws(() => parseCliArgs(["--runtime"]), /Missing value for --runtime/);
    assert.throws(() => parseCliArgs(["-m"]), /Missing value for -m/);
    assert.throws(() => parseCliArgs(["--bogus"]), /Unknown option '--bogus'/);
    assert.throws(() => parseCliArgs(["dir1", "dir2"]), /Unexpected positional argument 'dir2'/);
  });

  it("renders help with and without color", () => {
    const plain = renderHelp();
    assert.ok(plain.includes("Usage:"));
    assert.equal(plain.includes("\x1b["), false);
    const colored = renderHelp({ color: true });
    assert.ok(colored.includes("\x1b["));
  });

  it("rejects unsupported runtime, unsupported oidc-provider, and --oidc-provider with local-jwt", async () => {
    const output = new PassThrough();
    await assert.rejects(
      runCli(["--runtime", "cobol", "--yes"], {
        input: new PassThrough(),
        output,
        env: { NO_COLOR: "1" },
      }),
      /Unsupported runtime 'cobol'/,
    );
    await assert.rejects(
      runCli(["--auth", "local-jwt", "--oidc-provider", "keycloak", "--yes"], {
        input: new PassThrough(),
        output: new PassThrough(),
        env: { NO_COLOR: "1" },
      }),
      /--oidc-provider can only be used when --auth is 'oidc'/,
    );
    await assert.rejects(
      runCli(["--auth", "oidc", "--oidc-provider", "okta", "--yes"], {
        input: new PassThrough(),
        output: new PassThrough(),
        env: { NO_COLOR: "1" },
      }),
      /Unsupported OIDC provider 'okta'/,
    );
  });

  it("infers --auth oidc when --oidc-provider is provided and prints provider-specific next steps", async () => {
    const kcDir = path.join(TMP_ROOT, "cli-kc-inferred");
    let kcOut = "";
    const kcStream = new PassThrough();
    kcStream.on("data", (c) => {
      kcOut += c.toString("utf8");
    });

    await runCli([kcDir, "--runtime", "go", "--oidc-provider", "keycloak", "--no-ui", "--no-git", "--yes", "--from-local", REPO_ROOT], {
      input: new PassThrough(),
      output: kcStream,
      env: { NO_COLOR: "1" },
    });
    assert.ok(kcOut.includes("Keycloak OIDC"));
    assert.equal(fs.existsSync(path.join(kcDir, "infra", "keycloak", "modular-monolith-realm.json")), true);

    const clerkDir = path.join(TMP_ROOT, "cli-clerk-manual");
    let clerkOut = "";
    const clerkStream = new PassThrough();
    clerkStream.on("data", (c) => {
      clerkOut += c.toString("utf8");
    });

    await runCli([clerkDir, "--runtime", "go", "--oidc-provider", "clerk", "--no-ui", "--no-git", "--yes", "--from-local", REPO_ROOT], {
      input: new PassThrough(),
      output: clerkStream,
      env: { NO_COLOR: "1" },
    });
    assert.ok(clerkOut.includes("Manual OIDC setup: Configure Clerk"));
    assert.equal(fs.existsSync(path.join(clerkDir, "infra", "keycloak", "modular-monolith-realm.json")), false);
  });

  it("runs non-interactive runCli with defaults and prints reference summary", async () => {
    const targetDir = path.join(TMP_ROOT, "cli-noninteractive-ref");
    let out = "";
    const output = new PassThrough();
    output.on("data", (chunk) => {
      out += chunk.toString("utf8");
    });

    await runCli([targetDir, "--yes", "--no-git", "--from-local", REPO_ROOT], {
      input: new PassThrough(),
      output,
      env: { NO_COLOR: "1" },
    });

    assert.ok(out.includes("Scaffolded cli-noninteractive-ref"));
    assert.ok(out.includes("UI Console"));
    assert.ok(out.includes("re-target this modular monolith to my domain"));
    assert.equal(fs.existsSync(path.join(targetDir, "ModularMonolith.slnx")), true);
  });

  it("runs full interactive TTY flow in runCli (prompts for dir, runtime, mode, auth, oidc provider, event bus, ui)", async () => {
    const targetDir = path.join(TMP_ROOT, "cli-interactive-skel");
    const input = new PassThrough();
    const output = new PassThrough();
    input.isTTY = true;
    output.isTTY = true;

    let out = "";
    let stage = 0;
    output.on("data", (chunk) => {
      out += chunk.toString("utf8");
      if (stage === 0 && out.includes("Where should we create your Modular Monolith?")) {
        stage = 1;
        queueMicrotask(() => input.write(`${targetDir}\n`));
      } else if (stage === 1 && out.includes("Select [1-6]")) {
        stage = 2;
        queueMicrotask(() => input.write("3\n")); // go
      } else if (stage === 2 && out.includes("Select starting blueprint") && out.includes("Select [1-2]")) {
        stage = 3;
        queueMicrotask(() => input.write("2\n")); // skeleton
      } else if (stage === 3 && out.includes("Authentication mode") && out.lastIndexOf("Select [1-2]") > out.indexOf("Authentication mode")) {
        stage = 4;
        queueMicrotask(() => input.write("2\n")); // oidc
      } else if (stage === 4 && out.includes("Select OIDC Identity Provider") && out.includes("Select [1-8]")) {
        stage = 5;
        queueMicrotask(() => input.write("1\n")); // keycloak
      } else if (stage === 5 && out.includes("Event bus transport") && out.lastIndexOf("Select [1-2]") > out.indexOf("Event bus transport")) {
        stage = 6;
        queueMicrotask(() => input.write("2\n")); // rabbitmq
      } else if (stage === 6 && out.includes("Include React 19")) {
        stage = 7;
        queueMicrotask(() => input.write("n\n")); // no UI
      }
    });

    await runCli(["--no-git", "--from-local", REPO_ROOT], {
      input,
      output,
      env: { NO_COLOR: "1" },
    });

    assert.equal(stage, 7);
    assert.ok(out.includes("Scaffolded cli-interactive-skel"));
    assert.ok(out.includes("rabbitmq event bus"));
    const compose = fs.readFileSync(path.join(targetDir, "docker-compose.yml"), "utf8");
    assert.ok(compose.includes("rabbitmq:4.2-management-alpine"));
    assert.ok(out.includes("skeleton mode"));
    assert.ok(out.includes("Keycloak OIDC"));
    assert.ok(out.includes("DOMAIN_BRIEF.md"));
    assert.equal(out.includes("UI Console"), false);
    assert.equal(fs.existsSync(path.join(targetDir, "go.mod")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "DOMAIN_BRIEF.md")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "infra", "keycloak", "modular-monolith-realm.json")), true);
  });
});

describe("scaffoldProject error handling, git init, and remote download", () => {
  it("validates runtime, mode, authMode, non-empty targetDir, and invalid fromLocal", async () => {
    const emptyTarget = path.join(TMP_ROOT, "err-target");

    await assert.rejects(
      scaffoldProject({ targetDir: emptyTarget, projectName: "x", runtime: "unknown" }),
      /Unknown runtime 'unknown'/,
    );
    await assert.rejects(
      scaffoldProject({ targetDir: emptyTarget, projectName: "x", runtime: "go", mode: "bad" }),
      /Unknown mode 'bad'/,
    );
    await assert.rejects(
      scaffoldProject({ targetDir: emptyTarget, projectName: "x", runtime: "go", authMode: "saml" }),
      /Unknown auth mode 'saml'/,
    );
    await assert.rejects(
      scaffoldProject({
        targetDir: emptyTarget,
        projectName: "x",
        runtime: "go",
        authMode: "oidc",
        oidcProvider: "okta",
      }),
      /Unknown OIDC provider 'okta'/,
    );
    await assert.rejects(
      scaffoldProject({
        targetDir: emptyTarget,
        projectName: "x",
        runtime: "go",
        authMode: "local-jwt",
        oidcProvider: "keycloak",
      }),
      /oidcProvider can only be specified when authMode is 'oidc'/,
    );

    const nonEmptyDir = path.join(TMP_ROOT, "non-empty");
    fs.mkdirSync(nonEmptyDir, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDir, "existing.txt"), "hi", "utf8");
    await assert.rejects(
      scaffoldProject({
        targetDir: nonEmptyDir,
        projectName: "non-empty",
        runtime: "go",
        fromLocal: REPO_ROOT,
      }),
      /already exists and is not empty/,
    );

    const badLocal = path.join(TMP_ROOT, "bad-local-repo");
    fs.mkdirSync(badLocal, { recursive: true });
    await assert.rejects(
      scaffoldProject({
        targetDir: path.join(TMP_ROOT, "dest-bad-local"),
        projectName: "dest-bad-local",
        runtime: "go",
        fromLocal: badLocal,
      }),
      /Invalid --from-local repository root/,
    );
  });

  it("allows scaffolding into an existing empty directory and initializes git when initGit is true", async () => {
    const targetDir = path.join(TMP_ROOT, "existing-empty-git");
    fs.mkdirSync(targetDir, { recursive: true });

    const steps = [];
    const result = await scaffoldProject({
      targetDir,
      projectName: "existing-empty-git",
      runtime: "go",
      mode: "reference",
      authMode: "local-jwt",
      includeUi: false,
      initGit: true,
      fromLocal: REPO_ROOT,
      onStep: (msg) => steps.push(msg),
    });

    assert.ok(steps.length >= 3);
    assert.equal(result.gitInitialized, true);
    assert.equal(fs.existsSync(path.join(targetDir, ".git")), true);
  });

  it("downloads and extracts remote tarball archive when fromLocal is omitted and cleans up temp stage dir", async () => {
    const gzArchive = buildMinimalRemoteArchive();
    let requestedUrl = null;
    const restore = mock.method(https, "get", (url, _options, callback) => {
      requestedUrl = url;
      const req = new EventEmitter();
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      res.resume = () => {};
      queueMicrotask(() => {
        callback(res);
        res.emit("data", gzArchive);
        res.emit("end");
      });
      return req;
    });

    const targetDir = path.join(TMP_ROOT, "remote-go-app");
    try {
      const result = await scaffoldProject({
        targetDir,
        projectName: "remote-go-app",
        runtime: "go",
        mode: "reference",
        authMode: "oidc",
        oidcProvider: "keycloak",
        includeUi: false,
        initGit: false,
        repo: "acme/modular-monolith",
        ref: "release-1",
      });

      assert.equal(
        requestedUrl,
        "https://codeload.github.com/acme/modular-monolith/tar.gz/release-1",
      );
      assert.equal(fs.readFileSync(path.join(targetDir, "go.mod"), "utf8").split("\n")[0], "module remote-go-app");
      await scaffoldProject({
        targetDir: path.join(TMP_ROOT, "pinned-go-app"), projectName: "pinned",
        runtime: "go", mode: "reference", includeUi: false, initGit: false,
      });
      assert.match(requestedUrl, /\/tar\.gz\/[a-f0-9]{40}$/);
      assert.equal(result.targetDir, path.resolve(targetDir));
      assert.equal(result.oidcProvider, "keycloak");
      assert.equal(fs.existsSync(path.join(targetDir, "Dockerfile")), true);
      assert.equal(fs.existsSync(path.join(targetDir, "infra", "keycloak", "modular-monolith-realm.json")), true);
      const dockerfile = fs.readFileSync(path.join(targetDir, "Dockerfile"), "utf8");
      assert.equal(dockerfile.includes("runtimes/go"), false);
      assert.equal(fs.existsSync(path.join(targetDir, ".agents", "skills", "polyglot-adapters.md")), true);
    } finally {
      restore.mock.restore();
    }
  });

  it("throws on unsupported runtime in applySkeletonMode", () => {
    assert.throws(
      () => applySkeletonMode(TMP_ROOT, "elixir"),
      /Unsupported skeleton runtime: elixir/,
    );
  });
});

describe("bin/create-modular-monolith.mjs entrypoint", () => {
  it("prints version and exits 0 on --version", () => {
    const out = execFileSync(process.execPath, [BIN_PATH, "--version"], { encoding: "utf8" });
    assert.equal(out.trim(), PKG_VERSION);
  });

  it("prints error message to stderr and exits 1 on invalid option", () => {
    const res = spawnSync(process.execPath, [BIN_PATH, "--definitely-unknown"], {
      encoding: "utf8",
    });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes("Error: Unknown option '--definitely-unknown'"));
  });

  it("includes bin/create-modular-monolith.mjs and excludes test/ in npm pack tarball", () => {
    const npmCacheDir = path.join(TMP_ROOT, "npm-pack-cache");
    const packArgs = ["pack", "--dry-run", "--json", "--cache", npmCacheDir];
    const res = process.env.npm_execpath
      ? spawnSync(process.execPath, [process.env.npm_execpath, ...packArgs], {
          cwd: CLI_ROOT,
          encoding: "utf8",
        })
      : process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/s", "/c", "npm", ...packArgs], {
            cwd: CLI_ROOT,
            encoding: "utf8",
          })
        : spawnSync("npm", packArgs, {
            cwd: CLI_ROOT,
            encoding: "utf8",
          });
    assert.equal(res.status, 0, `npm pack failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    const pkgInfo = Array.isArray(parsed)
      ? parsed[0]
      : Array.isArray(parsed?.files)
        ? parsed
        : Object.values(parsed ?? {}).find((v) => Array.isArray(v?.files));
    assert.ok(Array.isArray(pkgInfo?.files), `Expected files array in npm pack JSON: ${res.stdout}`);
    const paths = new Set(pkgInfo.files.map((f) => f.path));
    assert.equal(paths.has("bin/create-modular-monolith.mjs"), true, "bin entrypoint missing from npm tarball");
    assert.equal(paths.has("package.json"), true);
    assert.equal(paths.has("README.md"), true);
    assert.equal(paths.has("LICENSE"), true);
    assert.equal(paths.has("src/cli.mjs"), true);
    for (const filePath of paths) {
      assert.equal(filePath.startsWith("test/"), false, `Unexpected test file packed: ${filePath}`);
    }
  });
});
