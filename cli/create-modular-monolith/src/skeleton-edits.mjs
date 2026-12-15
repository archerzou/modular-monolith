import fs from "node:fs";
import path from "node:path";

// Checked text edits for skeleton mode. Every edit must match: when the template changes so that a
// pattern no longer applies, scaffolding fails with the file and the edit that missed, instead of
// silently producing a project that still carries the commerce modules.

export const COMMERCE_MODULES = ["catalog", "inventory", "orders", "shipments"];

/** Commerce roles and the demo personas that use them. */
export const COMMERCE_ROLE_RE =
  /CatalogManager|WarehouseOperator|Catalog Manager|Warehouse Operator|catalog@example\.com|warehouse@example\.com/;

/** Commerce permission codes and the constants that hold them, in every runtime's naming style. */
export const COMMERCE_PERMISSION_RE = new RegExp(
  [
    String.raw`\b(?:catalog|inventory|orders|shipments):(?:read|modify|create|manage)\b`,
    String.raw`\b(?:READ|MODIFY|CREATE|MANAGE)_(?:CATALOG|INVENTORY|ORDERS|SHIPMENTS)\b`,
    String.raw`\b(?:Read|Modify|Create|Manage)(?:Catalog|Inventory|Orders|Shipments)\b`,
    String.raw`\bPerm(?:Catalog|Inventory|Orders|Shipments)(?:Read|Modify|Create|Manage)\b`,
  ].join("|"),
);

export const COMMERCE_RBAC_RE = new RegExp(`${COMMERCE_ROLE_RE.source}|${COMMERCE_PERMISSION_RE.source}`);

export class SkeletonRewriteError extends Error {}

function fail(rel, what) {
  throw new SkeletonRewriteError(
    `Skeleton rewrite failed: ${what} was not found in '${rel}'. The template has changed; update src/skeletons.mjs.`,
  );
}

function scanBrackets(line, startDepth = 0) {
  // Tracks bracket depth outside string literals ("…", '…', `…`) and line comments. A single quote only
  // opens a string when a closing quote follows on the same line, so Rust lifetimes ('a) are ignored.
  // `closedAt` is the index just past the bracket that brings the depth from positive back to 0.
  let depth = startDepth;
  let closedAt = -1;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === '"' || ch === "`" || (ch === "'" && line.indexOf("'", i + 1) > i + 1)) {
      for (i += 1; i < line.length && line[i] !== ch; i += 1) {
        if (line[i] === "\\") i += 1;
      }
      continue;
    }
    if (ch === "{" || ch === "(" || ch === "[") depth += 1;
    else if (ch === "}" || ch === ")" || ch === "]") {
      depth -= 1;
      if (depth === 0 && closedAt === -1) closedAt = i + 1;
    }
  }
  return { depth, closedAt };
}

const bracketDelta = (line) => scanBrackets(line).depth;

const indentOf = (line) => /^\s*/.exec(line)[0].length;

export class Source {
  constructor(text, rel) {
    this.text = text.replace(/\r\n/g, "\n");
    this.rel = rel;
  }

  /** Replaces every match of `pattern` (a string, or a RegExp honouring its own flags); it must match. */
  replace(pattern, replacement, what = String(pattern)) {
    if (typeof pattern === "string") {
      if (!this.text.includes(pattern)) fail(this.rel, what);
      this.text = this.text.replaceAll(pattern, replacement);
    } else {
      const probe = new RegExp(pattern.source, pattern.flags.replace("g", ""));
      if (!probe.test(this.text)) fail(this.rel, what);
      this.text = this.text.replace(pattern, replacement);
    }
    return this;
  }

  /** Drops lines matching `re`; at least `min` lines must go. */
  dropLines(re, what = String(re), min = 1) {
    let removed = 0;
    this.text = this.text
      .split("\n")
      .filter((line) => {
        const hit = re.test(line);
        if (hit) removed += 1;
        return !hit;
      })
      .join("\n");
    if (removed < min) fail(this.rel, what);
    return this;
  }

  /**
   * Drops whole statements, entries or functions starting at lines that match `startRe`. A block runs
   * until its brackets balance (an opening `{`/`(` on the next line counts), or in `python` mode until
   * the next line indented no deeper than the start. Annotations, attributes and comments directly
   * above a dropped block go with it. With `when`, only blocks whose text passes are dropped.
   */
  dropBlocks(startRe, { when = null, python = false, what = String(startRe), min = 1 } = {}) {
    const lines = this.text.split("\n");
    const out = [];
    let removed = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (!startRe.test(lines[i])) {
        out.push(lines[i]);
        continue;
      }
      const indent = indentOf(lines[i]);
      let end = i;
      let surplus = null;
      if (python) {
        for (let j = i + 1; j < lines.length; j += 1) {
          if (lines[j].trim() === "") continue;
          if (indentOf(lines[j]) <= indent) break;
          end = j;
        }
      } else {
        let depth = bracketDelta(lines[i]);
        let j = i;
        if (depth <= 0 && j + 1 < lines.length && /^\s*[{(]/.test(lines[j + 1])) {
          j += 1;
          depth += bracketDelta(lines[j]);
        }
        while (depth > 0 && j + 1 < lines.length) {
          j += 1;
          depth += bracketDelta(lines[j]);
        }
        if (depth > 0) fail(this.rel, `the end of the block starting '${lines[i].trim()}'`);
        end = j;
        if (depth < 0) {
          // The last line also closes an enclosing list, e.g. `});` for the final entry: keep the
          // enclosing closers on a line of their own.
          const before = lines.slice(i, end).reduce((d, l) => scanBrackets(l, d).depth, 0);
          const { closedAt } = scanBrackets(lines[end], before);
          surplus = `${" ".repeat(indent)}${lines[end].slice(closedAt).replace(/^,/, "").trim()}`;
        }
      }
      const block = lines.slice(i, end + 1).join("\n");
      if (when && !when(block)) {
        out.push(lines[i]);
        continue;
      }
      const attached = python ? /^\s*(?:@|#)/ : /^\s*(?:@|#\[|\/\/|\[[A-Z])/;
      while (out.length > 0 && indentOf(out.at(-1)) === indent && attached.test(out.at(-1)) && out.at(-1).trim() !== "") {
        out.pop();
      }
      removed += 1;
      if (surplus !== null) out.push(surplus);
      i = end;
    }
    if (removed < min) fail(this.rel, what);
    this.text = lines.length === 0 ? "" : out.join("\n");
    return this;
  }

  /** Unchecked cleanup, e.g. removing a trailing comma a dropped list entry left behind. */
  tidy(fn) {
    this.text = fn(this.text);
    return this;
  }
}

/** Identifiers a test file imports from the commerce modules, plus their module paths. */
export function commerceReferences(text) {
  const names = new Set();
  const mod = "(?:catalog|inventory|orders|shipments)";
  // TypeScript: import { a, type B, c as d } from "../src/modules/catalog/...";
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+"[^"]*modules/${mod}/[^"]*"`, "g"))) {
    for (const part of m[1].split(",")) {
      const name = part.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop().trim();
      if (name) names.add(name);
    }
  }
  // Python: from modular_monolith.modules.catalog.x import (a, b) / import a, b
  for (const m of text.matchAll(new RegExp(String.raw`from\s+\S*modules\.${mod}\S*\s+import\s+(\([^)]*\)|[^\n]+)`, "g"))) {
    for (const part of m[1].replace(/[()]/g, "").split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop().trim();
      if (name) names.add(name);
    }
  }
  // Java: import io.modularmonolith.modules.catalog....Name;
  for (const m of text.matchAll(new RegExp(String.raw`import\s+(?:static\s+)?io\.modularmonolith\.modules\.${mod}\.[\w.]*?\.(\w+);`, "g"))) {
    names.add(m[1]);
  }
  // Go: alias "…/internal/modules/catalog/…"
  for (const m of text.matchAll(new RegExp(String.raw`^\s*(\w+)\s+"[^"]*/internal/modules/${mod}(?:/[^"]*)?"`, "gm"))) {
    names.add(m[1]);
  }
  for (const m of text.matchAll(new RegExp(String.raw`^\s*"[^"]*/internal/modules/(${mod})"`, "gm"))) {
    names.add(m[1]);
  }
  const pathRe = new RegExp(String.raw`modules[/.:]+${mod}\b|/api/${mod}\b`);
  const nameRe = names.size > 0 ? new RegExp(String.raw`\b(?:${[...names].map((n) => n.replace(/\W/g, "")).join("|")})\b`) : null;
  return {
    names,
    mentions: (block) => pathRe.test(block) || (nameRe !== null && nameRe.test(block)),
  };
}

/** Drops commerce imports from a test file in any of the supported languages. */
export function dropCommerceImports(source) {
  const mod = "(?:catalog|inventory|orders|shipments)";
  return source
    .tidy((t) =>
      t
        .replace(new RegExp(String.raw`^import\s+(?:type\s+)?\{[^}]*\}\s+from\s+"[^"]*modules/${mod}/[^"]*";\n`, "gm"), "")
        .replace(new RegExp(String.raw`^from\s+\S*modules\.${mod}\S*\s+import\s+\([^)]*\)\n`, "gm"), "")
        .replace(new RegExp(String.raw`^from\s+\S*modules\.${mod}\S*\s+import\s+[^\n(]+\n`, "gm"), "")
        .replace(new RegExp(String.raw`^import\s+(?:static\s+)?io\.modularmonolith\.modules\.${mod}\.[\w.]+;\n`, "gm"), "")
        .replace(new RegExp(String.raw`^\s*(?:\w+\s+)?"[^"]*/internal/modules/${mod}(?:/[^"]*)?"\n`, "gm"), ""),
    );
}

/** Go: drops imports whose package name the file no longer uses. */
export function dropUnusedGoImports(source) {
  return source.tidy((t) => {
    const body = t.replace(/^import \([\s\S]*?\n\)/m, "");
    return t.replace(/^import \(([\s\S]*?)\n\)/m, (block, inner) => {
      const kept = inner.split("\n").filter((line) => {
        const m = /^\s*(?:(\w+)\s+)?"([^"]+)"/.exec(line);
        if (!m || m[1] === "_") return true;
        const segments = m[2].split("/");
        const last = /^v\d+$/.test(segments.at(-1)) ? segments.at(-2) : segments.at(-1);
        const name = m[1] ?? last.replace(/-/g, "");
        return new RegExp(`\\b${name}\\.`).test(body);
      });
      return `import (${kept.join("\n")}\n)`;
    });
  });
}

/** Python: drops classes left without a body after pruning, and collapses runs of blank lines. */
export function dropEmptyPythonClasses(source) {
  return source.tidy((t) => {
    const lines = t.split("\n");
    const out = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (/^class \w+.*:$/.test(lines[i])) {
        let j = i + 1;
        while (j < lines.length && lines[j].trim() === "") j += 1;
        if (j >= lines.length || !/^\s/.test(lines[j])) {
          i = j - 1;
          continue;
        }
      }
      out.push(lines[i]);
    }
    return out.join("\n").replace(/\n{4,}/g, "\n\n\n").replace(/\n+$/, "\n");
  });
}

const usedIn = (body, name) => new RegExp(`(?<![\\w$.])${name.replace(/\$/g, "\\$")}(?![\\w$])`).test(body);

/** TypeScript: drops named imports the file no longer uses, and import statements left empty. */
export function dropUnusedTsImports(source) {
  return source.tidy((t) => {
    const importRe = /^import\s+(type\s+)?\{([^}]*)\}\s+from\s+("[^"]+");\n/gm;
    const body = t.replace(importRe, "");
    return t.replace(importRe, (_stmt, typeOnly, names, from) => {
      const kept = names
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n !== "" && usedIn(body, n.replace(/^type\s+/, "").split(/\s+as\s+/).pop()));
      return kept.length === 0 ? "" : `import ${typeOnly ?? ""}{ ${kept.join(", ")} } from ${from};\n`;
    });
  });
}

/** Python: drops `from x import …` names the file no longer uses, and statements left empty. */
export function dropUnusedPythonImports(source) {
  return source.tidy((t) => {
    const importRe = /^from\s+(\S+)\s+import\s+(\([^)]*\)|[^\n(]+)\n/gm;
    const body = t.replace(importRe, "");
    return t.replace(importRe, (stmt, mod, names) => {
      if (mod === "__future__") return stmt;
      const kept = names
        .replace(/[()]/g, "")
        .split(",")
        .map((n) => n.trim())
        .filter((n) => n !== "" && usedIn(body, n.split(/\s+as\s+/).pop()));
      if (kept.length === 0) return "";
      const oneLine = `from ${mod} import ${kept.join(", ")}\n`;
      return oneLine.length <= 110 ? oneLine : `from ${mod} import (\n${kept.map((n) => `    ${n},`).join("\n")}\n)\n`;
    });
  });
}

export function createEditor(root) {
  const abs = (rel) => path.join(root, ...rel.split("/"));
  return {
    exists: (rel) => fs.existsSync(abs(rel)),
    /** File names directly inside a folder, sorted; the folder must exist. */
    list(rel) {
      if (!fs.existsSync(abs(rel))) fail(rel, "the folder");
      return fs.readdirSync(abs(rel)).sort();
    },
    remove(rel) {
      if (!fs.existsSync(abs(rel))) fail(rel, "the path");
      fs.rmSync(abs(rel), { recursive: true, force: true });
    },
    write(rel, content) {
      fs.mkdirSync(path.dirname(abs(rel)), { recursive: true });
      fs.writeFileSync(abs(rel), content, "utf8");
    },
    edit(rel, fn) {
      if (!fs.existsSync(abs(rel))) fail(rel, "the file");
      const source = new Source(fs.readFileSync(abs(rel), "utf8"), rel);
      fn(source);
      fs.writeFileSync(abs(rel), source.text, "utf8");
      return source.text;
    },
  };
}
