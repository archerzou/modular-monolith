import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const CLI_VERSION = JSON.parse(
  fs.readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"),
).version;

const SKIP_DIRS = new Set([
  ".git",
  ".github",
  ".vs",
  ".vscode",
  ".idea",
  ".worktrees",
  "bin",
  "obj",
  "target",
  "node_modules",
  "dist",
  "__pycache__",
  ".venv",
  ".pytest_cache",
  "TestResults",
]);

const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60_000;

export function fetchBuffer(url, maxRedirects = 5, { maxBytes = MAX_ARCHIVE_BYTES, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      {
        headers: {
          "User-Agent": `create-modular-monolith/${CLI_VERSION}`,
          Accept: "application/vnd.github+json, application/octet-stream, */*",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (maxRedirects <= 0) {
            reject(new Error(`Too many HTTP redirects fetching ${url}`));
            return;
          }
          const nextUrl = new URL(res.headers.location, url).toString();
          resolve(fetchBuffer(nextUrl, maxRedirects - 1, { maxBytes, timeoutMs }));
          return;
        }
        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`Failed to download template archive (${status}) from ${url}`));
          return;
        }
        const declared = Number(res.headers["content-length"] ?? 0);
        if (declared > maxBytes) {
          res.destroy();
          reject(new Error(`Template archive is ${declared} bytes, over the ${maxBytes}-byte limit (${url})`));
          return;
        }
        const chunks = [];
        let received = 0;
        res.on("data", (chunk) => {
          received += chunk.length;
          if (received > maxBytes) {
            res.destroy();
            reject(new Error(`Template archive exceeded the ${maxBytes}-byte limit (${url})`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", reject);
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`Timed out after ${timeoutMs} ms fetching ${url}`));
    });
    req.on("error", reject);
  });
}

function readTarString(buf, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && buf[end] !== 0) {
    end++;
  }
  return buf.subarray(start, end).toString("utf8");
}

function parsePaxRecords(buf) {
  const text = buf.toString("utf8");
  const attrs = {};
  let idx = 0;
  while (idx < text.length) {
    const spaceIdx = text.indexOf(" ", idx);
    if (spaceIdx === -1) {
      break;
    }
    const recordLen = Number.parseInt(text.slice(idx, spaceIdx), 10);
    if (!Number.isFinite(recordLen) || recordLen <= 0) {
      break;
    }
    const record = text.slice(spaceIdx + 1, idx + recordLen - 1);
    const eqIdx = record.indexOf("=");
    if (eqIdx !== -1) {
      attrs[record.slice(0, eqIdx)] = record.slice(eqIdx + 1);
    }
    idx += recordLen;
  }
  return attrs;
}

export function extractTarGzBuffer(gzipBuffer, destDir, { stripComponents = 1 } = {}) {
  const tarBuffer = zlib.gunzipSync(gzipBuffer);
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, { recursive: true });

  let offset = 0;
  let paxHeader = {};
  let gnuLongPath = null;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      continue;
    }

    const name = readTarString(header, 0, 100);
    const modeOctal = readTarString(header, 100, 8).trim();
    const sizeOctal = readTarString(header, 124, 12).trim();
    const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const prefix = readTarString(header, 345, 155);

    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    const payload = tarBuffer.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "x") {
      paxHeader = parsePaxRecords(payload);
      continue;
    }
    if (typeFlag === "L") {
      gnuLongPath = payload.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    let fullEntryPath =
      paxHeader.path ??
      gnuLongPath ??
      (prefix ? `${prefix.replace(/\/+$/, "")}/${name}` : name);

    paxHeader = {};
    gnuLongPath = null;

    const segments = fullEntryPath
      .replace(/\\/g, "/")
      .split("/")
      .filter((s) => s.length > 0 && s !== ".");

    if (segments.length <= stripComponents) {
      continue;
    }

    const relSegments = segments.slice(stripComponents);
    if (relSegments.some((s) => s === "..")) {
      throw new Error(`Refusing unsafe archive path: ${fullEntryPath}`);
    }

    const targetPath = path.resolve(absDest, ...relSegments);
    if (!targetPath.startsWith(absDest + path.sep) && targetPath !== absDest) {
      throw new Error(`Refusing archive path outside destination: ${fullEntryPath}`);
    }

    if (typeFlag === "5") {
      fs.mkdirSync(targetPath, { recursive: true });
    } else if (typeFlag === "0") {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, payload);
      const mode = modeOctal ? Number.parseInt(modeOctal, 8) : 0o644;
      if ((mode & 0o111) !== 0 && process.platform !== "win32") {
        fs.chmodSync(targetPath, 0o755);
      }
    }
  }
}

export function copyCleanDirectory(srcDir, dstDir, { extraSkip = new Set() } = {}) {
  if (!fs.existsSync(srcDir)) {
    return;
  }
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || extraSkip.has(entry.name)) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyCleanDirectory(srcPath, dstPath, { extraSkip });
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}
