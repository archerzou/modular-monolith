import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CATALOG_SCHEMA } from "../src/modules/catalog/database/schema.js";
import { INVENTORY_SCHEMA } from "../src/modules/inventory/database/schema.js";
import { ORDERS_SCHEMA } from "../src/modules/orders/database/schema.js";
import { SHIPMENTS_SCHEMA } from "../src/modules/shipments/database/schema.js";
import { USERS_SCHEMA } from "../src/modules/users/database/schema.js";
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(THIS_DIR, "..");
const SRC_ROOT = path.join(PROJECT_ROOT, "src");

interface ModuleDescriptor {
  readonly folder: string;
  readonly schema: string;
}

const MODULES: readonly ModuleDescriptor[] = [
  { folder: "users", schema: USERS_SCHEMA },
  { folder: "catalog", schema: CATALOG_SCHEMA },
  { folder: "inventory", schema: INVENTORY_SCHEMA },
  { folder: "orders", schema: ORDERS_SCHEMA },
  { folder: "shipments", schema: SHIPMENTS_SCHEMA },
];

function normalizeRelPath(absPath: string): string {
  return path.relative(PROJECT_ROOT, absPath).split(path.sep).join("/");
}

function collectTsFiles(dir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

interface ParsedSource {
  readonly absPath: string;
  readonly relPath: string;
  readonly rawImports: readonly string[];
  readonly resolvedInternalImports: readonly string[];
  readonly stringLiterals: readonly string[];
}

function resolveInternalImport(importerAbsPath: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) {
    return null;
  }
  const importerDir = path.dirname(importerAbsPath);
  const candidateBase = path.resolve(importerDir, specifier);

  const candidates: string[] = [];
  if (candidateBase.endsWith(".js")) {
    candidates.push(`${candidateBase.slice(0, -3)}.ts`);
  }
  candidates.push(candidateBase);
  candidates.push(`${candidateBase}.ts`);
  candidates.push(path.join(candidateBase, "index.ts"));

  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return normalizeRelPath(c);
    }
  }

  return normalizeRelPath(candidateBase);
}

function scanTypeScriptSource(content: string): {
  readonly rawImports: readonly string[];
  readonly stringLiterals: readonly string[];
} {
  const stringLiterals: string[] = [];
  let stripped = "";
  let i = 0;

  const readQuoted = (quote: string): { value: string; end: number } => {
    let out = "";
    let idx = i + 1;
    while (idx < content.length) {
      const ch = content[idx]!;
      if (ch === "\\" && idx + 1 < content.length) {
        const next = content[idx + 1]!;
        if (next === "n") out += "\n";
        else if (next === "r") out += "\r";
        else if (next === "t") out += "\t";
        else out += next;
        idx += 2;
        continue;
      }
      if (ch === quote) {
        return { value: out, end: idx + 1 };
      }
      out += ch;
      idx++;
    }
    return { value: out, end: content.length };
  };

  const readTemplate = (startIdx: number): { value: string; end: number } => {
    let out = "";
    let idx = startIdx + 1;
    while (idx < content.length) {
      const ch = content[idx]!;
      if (ch === "\\" && idx + 1 < content.length) {
        out += content[idx + 1]!;
        idx += 2;
        continue;
      }
      if (ch === "$" && content[idx + 1] === "{") {
        out += "__EXPR__";
        idx += 2;
        let depth = 1;
        while (idx < content.length && depth > 0) {
          const inner = content[idx]!;
          if (inner === "{") depth++;
          else if (inner === "}") depth--;
          else if (inner === "'" || inner === '"') {
            i = idx;
            const nested = readQuoted(inner);
            stringLiterals.push(nested.value);
            idx = nested.end;
            continue;
          } else if (inner === "`") {
            const nested = readTemplate(idx);
            stringLiterals.push(nested.value);
            idx = nested.end;
            continue;
          }
          idx++;
        }
        continue;
      }
      if (ch === "`") {
        return { value: out, end: idx + 1 };
      }
      out += ch;
      idx++;
    }
    return { value: out, end: content.length };
  };

  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];

    if (ch === "/" && next === "/") {
      const nl = content.indexOf("\n", i + 2);
      stripped += " ";
      i = nl === -1 ? content.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = content.indexOf("*/", i + 2);
      stripped += " ";
      i = end === -1 ? content.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const parsed = readQuoted(ch);
      stringLiterals.push(parsed.value);
      stripped += content.slice(i, parsed.end);
      i = parsed.end;
      continue;
    }
    if (ch === "`") {
      const parsed = readTemplate(i);
      stringLiterals.push(parsed.value);
      stripped += "``";
      i = parsed.end;
      continue;
    }

    stripped += ch;
    i++;
  }

  const rawImports: string[] = [];
  const importRegex =
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of stripped.matchAll(importRegex)) {
    const spec = match[1] ?? match[2];
    if (spec) {
      rawImports.push(spec);
    }
  }

  return { rawImports, stringLiterals };
}

function parseAllSrcFiles(): readonly ParsedSource[] {
  const tsFiles = collectTsFiles(SRC_ROOT);
  return tsFiles.map((absPath) => {
    const content = fs.readFileSync(absPath, "utf8");
    const { rawImports, stringLiterals } = scanTypeScriptSource(content);

    const resolvedInternalImports = rawImports
      .map((spec) => resolveInternalImport(absPath, spec))
      .filter((v): v is string => v !== null);

    return {
      absPath,
      relPath: normalizeRelPath(absPath),
      rawImports,
      resolvedInternalImports,
      stringLiterals,
    };
  });
}

const ALL_PARSED = parseAllSrcFiles();

describe("TypeScript Architecture & Schema-per-Module Guardrails", () => {
  const FRAMEWORK_PACKAGES = ["hono", "@hono/node-server", "pg", "postgres"];
  const SQL_DRIVERS = ["pg", "postgres"];
  const importsPackage = (raw: string, pkgs: readonly string[]): boolean =>
    pkgs.some((pkg) => raw === pkg || raw.startsWith(`${pkg}/`));
  const moduleOf = (relPath: string): { module: string; area: string } | null => {
    const parts = relPath.split("/");
    if (parts[0] !== "src" || parts[1] !== "modules" || parts.length < 4) {
      return null;
    }
    return { module: parts[2]!, area: parts.length === 4 ? "root" : parts[3]! };
  };
  const SQL_STATEMENT =
    /(?<!\.)\b(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+INTO\s|UPDATE\b[\s\S]*\bSET\b|DELETE\s+FROM\s|CREATE\s+TABLE\s)/i;

  it("discovers all 5 modules, each with a root plus contracts, domain, features and database folders", () => {
    assert.ok(ALL_PARSED.length >= 25, "Expected all production TypeScript source files in src/");

    for (const mod of MODULES) {
      for (const required of ["index.ts", "contracts/index.ts", "domain/index.ts"]) {
        const expected = `src/modules/${mod.folder}/${required}`;
        assert.ok(ALL_PARSED.some((f) => f.relPath === expected), `Missing module file: ${expected}`);
      }
      for (const folder of ["features", "database"]) {
        assert.ok(
          ALL_PARSED.some((f) => f.relPath.startsWith(`src/modules/${mod.folder}/${folder}/`)),
          `Module '${mod.folder}' must have a ${folder}/ folder`,
        );
      }
    }

    const allowedAreas = new Set(["root", "contracts", "domain", "features", "database"]);
    for (const file of ALL_PARSED) {
      const owner = moduleOf(file.relPath);
      if (owner) {
        assert.ok(
          allowedAreas.has(owner.area),
          `Unexpected module folder in ${file.relPath}. Modules contain only index.ts, contracts/, domain/, features/ and database/.`,
        );
      }
    }

    assert.ok(
      ALL_PARSED.some((f) => f.relPath === "src/modules/catalog/contracts/catalog-public-api.ts"),
      "Catalog module must expose its synchronous read-only public API in contracts/",
    );
  });

  for (const mod of MODULES) {
    it(`Module Isolation: '${mod.folder}' only imports other modules' contracts`, () => {
      const moduleFiles = ALL_PARSED.filter((f) => f.relPath.startsWith(`src/modules/${mod.folder}/`));
      assert.ok(moduleFiles.length > 0);

      for (const file of moduleFiles) {
        for (const target of file.resolvedInternalImports) {
          const owner = moduleOf(target);
          if (!owner || owner.module === mod.folder) {
            continue;
          }
          assert.equal(
            owner.area,
            "contracts",
            `Illegal cross-module import in ${file.relPath} -> ${target}. Only another module's contracts/ is permitted.`,
          );
        }
      }
    });
  }

  it("Host Boundary: src/api and src/common only use a module's root index.ts or its contracts", () => {
    for (const file of ALL_PARSED) {
      if (moduleOf(file.relPath)) {
        continue;
      }
      for (const target of file.resolvedInternalImports) {
        const owner = moduleOf(target);
        if (!owner) {
          continue;
        }
        assert.ok(
          owner.area === "root" || owner.area === "contracts",
          `Host boundary violation: ${file.relPath} imports ${target}. Use the module's index.ts or contracts/.`,
        );
        assert.ok(
          !file.relPath.startsWith("src/common/"),
          `src/common must not depend on modules: ${file.relPath} -> ${target}`,
        );
      }
    }
  });

  it("Contracts: contracts/ has zero dependencies on module internals, frameworks or drivers", () => {
    const contractFiles = ALL_PARSED.filter((f) => moduleOf(f.relPath)?.area === "contracts");
    assert.ok(contractFiles.length >= 6);

    for (const file of contractFiles) {
      for (const raw of file.rawImports) {
        assert.ok(!importsPackage(raw, FRAMEWORK_PACKAGES), `Contract file ${file.relPath} must not import '${raw}'`);
      }
      for (const resolved of file.resolvedInternalImports) {
        const owner = moduleOf(resolved);
        assert.ok(
          owner === null ? resolved.startsWith("src/common/domain/") || resolved === "src/common/event-bus/events.ts" : owner.area === "contracts",
          `Contract file ${file.relPath} must not depend on '${resolved}'`,
        );
      }
    }
  });

  for (const mod of MODULES) {
    it(`Domain Purity: '${mod.folder}/domain' has zero outward or framework/SQL/HTTP imports`, () => {
      const domainFiles = ALL_PARSED.filter((f) => f.relPath.startsWith(`src/modules/${mod.folder}/domain/`));
      assert.ok(domainFiles.length > 0);

      for (const file of domainFiles) {
        for (const raw of file.rawImports) {
          assert.ok(!importsPackage(raw, FRAMEWORK_PACKAGES), `Domain file ${file.relPath} illegally imports '${raw}'`);
        }
        for (const target of file.resolvedInternalImports) {
          assert.ok(
            target.startsWith(`src/modules/${mod.folder}/domain/`) || target.startsWith("src/common/domain/"),
            `Domain purity violation in ${file.relPath} -> ${target}`,
          );
        }
      }
    });

    it(`Features: '${mod.folder}/features' never imports the module root, the host, or the SQL driver`, () => {
      const featureFiles = ALL_PARSED.filter((f) => f.relPath.startsWith(`src/modules/${mod.folder}/features/`));
      assert.ok(featureFiles.length > 0);

      for (const file of featureFiles) {
        for (const raw of file.rawImports) {
          assert.ok(!importsPackage(raw, SQL_DRIVERS), `Feature file ${file.relPath} illegally imports SQL driver '${raw}'`);
        }
        for (const target of file.resolvedInternalImports) {
          assert.ok(
            target !== `src/modules/${mod.folder}/index.ts` && !target.startsWith("src/api/") && (!target.startsWith("src/common/event-bus/") || target === "src/common/event-bus/events.ts"),
            `Feature layer violation in ${file.relPath} -> ${target}`,
          );
        }
      }
    });

    it(`Database: '${mod.folder}/database' never imports features, the module root, HTTP or the host`, () => {
      const dbFiles = ALL_PARSED.filter((f) => f.relPath.startsWith(`src/modules/${mod.folder}/database/`));
      assert.ok(dbFiles.length > 0);

      for (const file of dbFiles) {
        for (const raw of file.rawImports) {
          assert.ok(!importsPackage(raw, ["hono", "@hono/node-server"]), `Database file ${file.relPath} illegally imports '${raw}'`);
        }
        for (const target of file.resolvedInternalImports) {
          const owner = moduleOf(target);
          assert.ok(
            !target.startsWith("src/api/") && !target.startsWith("src/common/web/") && (owner === null || (owner.area !== "features" && owner.area !== "root")),
            `Database layer violation in ${file.relPath} -> ${target}`,
          );
        }
      }
    });
  }

  it("No Service Interfaces: features/ and database/ declare no interfaces that their own classes implement", () => {
    for (const file of ALL_PARSED) {
      const area = moduleOf(file.relPath)?.area;
      if (area !== "features" && area !== "database") {
        continue;
      }
      const content = fs.readFileSync(file.absPath, "utf8");
      for (const match of content.matchAll(/\bimplements\s+(\w+)/g)) {
        const name = match[1]!;
        const declaredLocally = ALL_PARSED.some((other) => {
          const otherArea = moduleOf(other.relPath)?.area;
          return (
            (otherArea === "features" || otherArea === "database") &&
            new RegExp(`\\binterface\\s+${name}\\b`).test(fs.readFileSync(other.absPath, "utf8"))
          );
        });
        assert.ok(
          !declaredLocally,
          `${file.relPath} implements '${name}', an interface declared in features/ or database/. Use the concrete class instead.`,
        );
      }
    }
  });

  it("Endpoints live next to their handlers: only features/ registers HTTP routes", () => {
    const routeRegistration = /\brouter\.(?:get|post|put|patch|delete)\(/;
    for (const file of ALL_PARSED) {
      const owner = moduleOf(file.relPath);
      if (!owner || owner.area === "features") {
        continue;
      }
      const content = fs.readFileSync(file.absPath, "utf8");
      assert.ok(!routeRegistration.test(content), `${file.relPath} registers HTTP routes. Endpoints belong in features/.`);
    }
  });

  it("SQL lives only in a module's database/ or features/ folders", () => {
    for (const file of ALL_PARSED) {
      const owner = moduleOf(file.relPath);
      if (!owner || owner.area === "database" || owner.area === "features") {
        continue;
      }
      for (const literal of file.stringLiterals) {
        assert.ok(!SQL_STATEMENT.test(literal), `SQL found in ${file.relPath}. Move it to database/ or features/.`);
      }
    }
  });

  it("Acyclic Graph: file and package dependency graphs contain zero cycles", () => {
    const graph = new Map<string, readonly string[]>();
    for (const file of ALL_PARSED) {
      graph.set(file.relPath, file.resolvedInternalImports);
    }

    const color = new Map<string, 0 | 1 | 2>();
    const stack: string[] = [];

    const dfs = (node: string): void => {
      const state = color.get(node) ?? 0;
      if (state === 1) {
        const cycleStart = stack.indexOf(node);
        const cycle = [...stack.slice(cycleStart), node].join(" -> ");
        assert.fail(`Cyclic dependency detected: ${cycle}`);
      }
      if (state === 2) {
        return;
      }

      color.set(node, 1);
      stack.push(node);

      for (const next of graph.get(node) ?? []) {
        dfs(next);
      }

      stack.pop();
      color.set(node, 2);
    };

    for (const node of graph.keys()) {
      dfs(node);
    }
  });

  it("Schema Ownership: all 5 modules own unique snake_case schemas and never 'public'", () => {
    const seen = new Set<string>();
    for (const mod of MODULES) {
      assert.match(mod.schema, /^[a-z][a-z0-9_]*$/);
      assert.notEqual(mod.schema.toLowerCase(), "public");
      assert.ok(!seen.has(mod.schema), `Duplicate schema '${mod.schema}'`);
      seen.add(mod.schema);
    }
    assert.equal(seen.size, 5);
  });

  for (const mod of MODULES) {
    it(`SQL Schema-per-Module Guardrail: '${mod.folder}' SQL queries only target '${mod.schema}.<table>'`, () => {
      const moduleFiles = ALL_PARSED.filter((f) =>
        f.relPath.startsWith(`src/modules/${mod.folder}/`),
      );

      const sqlKeywordCheck =
        /(?<!\.)\b(?:SELECT\b[\s\S]*\bFROM\b|INSERT\s+INTO\s|UPDATE\b[\s\S]*\bSET\b|DELETE\s+FROM\s|CREATE\s+TABLE\s)/i;
      // Identifiers may be quoted, as in users."__EFMigrationsHistory"; the quotes are not part of the name.
      const fromJoinIntoRegex =
        /\b(?:FROM|JOIN|INTO)\s+(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)\b/gi;
      const updateClauseRegex =
        /(?<!\.)(?<!\bDO\s+)(?<!\bFOR\s+)\bUPDATE\s+(?:([a-zA-Z_][a-zA-Z0-9_]*)\.)?([a-zA-Z_][a-zA-Z0-9_]*)\b/gi;

      let checkedStatements = 0;

      for (const file of moduleFiles) {
        for (const literal of file.stringLiterals) {
          if (!sqlKeywordCheck.test(literal)) {
            continue;
          }
          checkedStatements += 1;

          for (const regex of [fromJoinIntoRegex, updateClauseRegex]) {
            regex.lastIndex = 0;
            let match: RegExpExecArray | null = regex.exec(literal);
            while (match !== null) {
              const schemaToken = match[1] ?? "";
              const tableToken = match[2] ?? "";

              // Ignore SQL keyword 'OF' if FOR UPDATE OF ever appears, or 'SET'
              if (tableToken.toUpperCase() === "SET") {
                match = regex.exec(literal);
                continue;
              }

              assert.ok(
                schemaToken.length > 0,
                `Unqualified SQL table '${tableToken}' in ${file.relPath}. Every table must be prefixed with '${mod.schema}.'.`,
              );
              assert.notEqual(
                schemaToken.toLowerCase(),
                "public",
                `Forbidden 'public.${tableToken}' SQL table reference in ${file.relPath}.`,
              );
              assert.equal(
                schemaToken,
                mod.schema,
                `Cross-schema SQL violation in ${file.relPath}: referenced '${schemaToken}.${tableToken}', but module '${mod.folder}' owns only '${mod.schema}'.`,
              );

              match = regex.exec(literal);
            }
          }
        }
      }

      assert.ok(
        checkedStatements >= 3,
        `Expected SQL statements to be scanned and verified in module '${mod.folder}'`,
      );
    });
  }
});
