import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { after, describe, it, mock } from "node:test";
import zlib from "node:zlib";
import { copyCleanDirectory, extractTarGzBuffer, fetchBuffer } from "../src/tarball.mjs";

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "cmm-tarball-test-"));

after(() => {
  if (fs.existsSync(TMP_ROOT)) {
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  }
});

function createTarEntry({
  name = "",
  mode = "0000644",
  typeFlag = "0",
  prefix = "",
  content = Buffer.alloc(0),
}) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), "utf8");
  if (mode) {
    header.write(mode, 100, Math.min(mode.length, 8), "utf8");
  }
  const sizeOctal = payload.length > 0 ? payload.length.toString(8).padStart(11, "0") : "";
  if (sizeOctal) {
    header.write(sizeOctal, 124, 12, "utf8");
  }
  header[156] = typeFlag === "\0" ? 0 : typeFlag.charCodeAt(0);
  if (prefix) {
    header.write(prefix, 345, Math.min(Buffer.byteLength(prefix), 155), "utf8");
  }

  const paddedLen = Math.ceil(payload.length / 512) * 512;
  const paddedPayload = Buffer.alloc(paddedLen, 0);
  payload.copy(paddedPayload);
  return Buffer.concat([header, paddedPayload]);
}

function buildTarGz(entries) {
  const eof = Buffer.alloc(1024, 0);
  const tar = Buffer.concat([...entries.map(createTarEntry), eof]);
  return zlib.gzipSync(tar);
}

function makePaxRecord(key, value) {
  const body = `${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 2;
  while (true) {
    const candidate = `${len} ${body}`;
    if (Buffer.byteLength(candidate) === len) {
      return candidate;
    }
    len = Buffer.byteLength(candidate);
  }
}

describe("tarball module", () => {
  describe("fetchBuffer", () => {
    it("downloads and concatenates response chunks on HTTP 200", async () => {
      let seenHeaders = null;
      const restore = mock.method(https, "get", (_url, options, callback) => {
        seenHeaders = options.headers;
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.resume = () => {};
        queueMicrotask(() => {
          callback(res);
          res.emit("data", Buffer.from("hello "));
          res.emit("data", Buffer.from("modular_monolith"));
          res.emit("end");
        });
        return req;
      });

      try {
        const buf = await fetchBuffer("https://example.com/archive.tar.gz");
        assert.equal(buf.toString("utf8"), "hello modular_monolith");
        assert.ok(seenHeaders["User-Agent"].startsWith("create-modular-monolith/"));
      } finally {
        restore.mock.restore();
      }
    });

    it("rejects archives over the size cap and requests that time out", async () => {
      let restore = mock.method(https, "get", (_url, _options, callback) => {
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.destroy = () => {};
        queueMicrotask(() => {
          callback(res);
          res.emit("data", Buffer.alloc(8));
          res.emit("data", Buffer.alloc(8));
          res.emit("end");
        });
        return req;
      });
      try {
        await assert.rejects(fetchBuffer("https://example.com/a.tgz", 5, { maxBytes: 10 }), /exceeded the 10-byte limit/);
      } finally {
        restore.mock.restore();
      }

      restore = mock.method(https, "get", (_url, options, _callback) => {
        const req = new EventEmitter();
        req.destroy = (err) => queueMicrotask(() => req.emit("error", err));
        queueMicrotask(() => req.emit("timeout"));
        assert.equal(options.timeout, 25);
        return req;
      });
      try {
        await assert.rejects(fetchBuffer("https://example.com/a.tgz", 5, { timeoutMs: 25 }), /Timed out after 25 ms/);
      } finally {
        restore.mock.restore();
      }
    });

    it("follows HTTP 3xx redirects up to maxRedirects and rejects when exceeded", async () => {
      const requestedUrls = [];
      const restore = mock.method(https, "get", (url, _options, callback) => {
        requestedUrls.push(url);
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.resume = () => {};
        if (url === "https://example.com/start") {
          res.statusCode = 302;
          res.headers = { location: "/final.tar.gz" };
          queueMicrotask(() => callback(res));
        } else {
          res.statusCode = 200;
          res.headers = {};
          queueMicrotask(() => {
            callback(res);
            res.emit("data", Buffer.from("redirected-ok"));
            res.emit("end");
          });
        }
        return req;
      });

      try {
        const buf = await fetchBuffer("https://example.com/start", 2);
        assert.equal(buf.toString("utf8"), "redirected-ok");
        assert.deepEqual(requestedUrls, [
          "https://example.com/start",
          "https://example.com/final.tar.gz",
        ]);

        await assert.rejects(
          fetchBuffer("https://example.com/start", 0),
          /Too many HTTP redirects/,
        );
      } finally {
        restore.mock.restore();
      }
    });

    it("rejects on non-2xx status codes, response errors, and request errors", async () => {
      // Non-2xx status
      const r1 = mock.method(https, "get", (_url, _options, callback) => {
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.statusCode = 404;
        res.headers = {};
        res.resume = () => {};
        queueMicrotask(() => callback(res));
        return req;
      });
      try {
        await assert.rejects(
          fetchBuffer("https://example.com/missing.tar.gz"),
          /Failed to download template archive \(404\)/,
        );
      } finally {
        r1.mock.restore();
      }

      // Undefined statusCode (0)
      const r2 = mock.method(https, "get", (_url, _options, callback) => {
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.headers = {};
        res.resume = () => {};
        queueMicrotask(() => callback(res));
        return req;
      });
      try {
        await assert.rejects(
          fetchBuffer("https://example.com/empty-status"),
          /Failed to download template archive \(0\)/,
        );
      } finally {
        r2.mock.restore();
      }

      // Response error
      const r3 = mock.method(https, "get", (_url, _options, callback) => {
        const req = new EventEmitter();
        const res = new EventEmitter();
        res.statusCode = 200;
        res.headers = {};
        res.resume = () => {};
        queueMicrotask(() => {
          callback(res);
          res.emit("error", new Error("stream reset"));
        });
        return req;
      });
      try {
        await assert.rejects(fetchBuffer("https://example.com/res-err"), /stream reset/);
      } finally {
        r3.mock.restore();
      }

      // Request error
      const r4 = mock.method(https, "get", () => {
        const req = new EventEmitter();
        queueMicrotask(() => req.emit("error", new Error("ECONNREFUSED")));
        return req;
      });
      try {
        await assert.rejects(fetchBuffer("https://example.com/req-err"), /ECONNREFUSED/);
      } finally {
        r4.mock.restore();
      }
    });
  });

  describe("extractTarGzBuffer", () => {
    it("extracts regular files, directories, USTAR prefix, PAX headers, GNU LongLink, and ignores global PAX", () => {
      const dest = path.join(TMP_ROOT, "extracted-ok");
      const paxPayload =
        makePaxRecord("path", "repo-main/pax-dir/very-long-pax-file.txt") +
        makePaxRecord("comment", "ignored-meta") +
        "12 noequals\n" +
        "0 badlen\n";
      const paxNoSpace = "nospace";

      const gz = buildTarGz([
        // Root dir skipped by stripComponents=1
        { name: "repo-main/", typeFlag: "5" },
        // Global PAX header ('g') ignored
        { name: "pax_global_header", typeFlag: "g", content: "20 comment=global\n" },
        // Directory entry ('5')
        { name: "repo-main/empty-dir/", typeFlag: "5" },
        // Regular file with NUL typeFlag ('\0') and executable mode
        { name: "repo-main/scripts/run.sh", mode: "0000755", typeFlag: "\0", content: "#!/bin/sh\necho hi\n" },
        // Regular file using USTAR prefix (with trailing slash) and empty mode
        { name: "nested.txt", prefix: "repo-main/prefixed/", mode: "", typeFlag: "0", content: "from-prefix" },
        // PAX extended header ('x') overriding path
        { name: "PaxHeader", typeFlag: "x", content: paxPayload },
        { name: "placeholder", typeFlag: "0", content: "from-pax" },
        // PAX header with malformed record lacking space (falls back cleanly to entry name)
        { name: "PaxHeaderBad", typeFlag: "x", content: paxNoSpace },
        { name: "repo-main/./fallback\\win.txt", typeFlag: "0", content: "fallback-ok" },
        // GNU LongLink ('L') overriding path with trailing NUL bytes
        { name: "././@LongLink", typeFlag: "L", content: "repo-main/gnu/long-name.txt\0\0" },
        { name: "short", typeFlag: "0", content: "from-gnu-long" },
        // Unsupported typeFlag (e.g. symlink '2') safely skipped
        { name: "repo-main/link", typeFlag: "2", content: "" },
      ]);

      extractTarGzBuffer(gz, dest, { stripComponents: 1 });

      assert.equal(fs.existsSync(path.join(dest, "empty-dir")), true);
      assert.equal(
        fs.readFileSync(path.join(dest, "scripts", "run.sh"), "utf8"),
        "#!/bin/sh\necho hi\n",
      );
      assert.equal(
        fs.readFileSync(path.join(dest, "prefixed", "nested.txt"), "utf8"),
        "from-prefix",
      );
      assert.equal(
        fs.readFileSync(path.join(dest, "pax-dir", "very-long-pax-file.txt"), "utf8"),
        "from-pax",
      );
      assert.equal(
        fs.readFileSync(path.join(dest, "fallback", "win.txt"), "utf8"),
        "fallback-ok",
      );
      assert.equal(
        fs.readFileSync(path.join(dest, "gnu", "long-name.txt"), "utf8"),
        "from-gnu-long",
      );
      assert.equal(fs.existsSync(path.join(dest, "link")), false);
    });

    it("refuses archive entries containing path traversal segments", () => {
      const dest = path.join(TMP_ROOT, "extracted-unsafe");
      const gz = buildTarGz([
        { name: "repo-main/../../escape.txt", typeFlag: "0", content: "evil" },
      ]);
      assert.throws(
        () => extractTarGzBuffer(gz, dest, { stripComponents: 1 }),
        /Refusing unsafe archive path/,
      );
    });

    it("works with default options (stripComponents = 1)", () => {
      const dest = path.join(TMP_ROOT, "extracted-default");
      const gz = buildTarGz([
        { name: "top/hello.txt", typeFlag: "0", content: "world" },
      ]);
      extractTarGzBuffer(gz, dest);
      assert.equal(fs.readFileSync(path.join(dest, "hello.txt"), "utf8"), "world");
    });
  });

  describe("copyCleanDirectory", () => {
    it("returns cleanly when source directory does not exist", () => {
      const missingSrc = path.join(TMP_ROOT, "does-not-exist");
      const dst = path.join(TMP_ROOT, "dst-missing");
      copyCleanDirectory(missingSrc, dst);
      assert.equal(fs.existsSync(dst), false);
    });

    it("copies nested files while skipping default build dirs and extraSkip entries", () => {
      const src = path.join(TMP_ROOT, "copy-src");
      const dst = path.join(TMP_ROOT, "copy-dst");
      fs.mkdirSync(path.join(src, "keep", "nested"), { recursive: true });
      fs.mkdirSync(path.join(src, "node_modules", "pkg"), { recursive: true });
      fs.mkdirSync(path.join(src, ".git"), { recursive: true });
      fs.mkdirSync(path.join(src, "custom-skip"), { recursive: true });

      fs.writeFileSync(path.join(src, "root.txt"), "root", "utf8");
      fs.writeFileSync(path.join(src, "keep", "nested", "a.txt"), "nested", "utf8");
      fs.writeFileSync(path.join(src, "node_modules", "pkg", "index.js"), "skip", "utf8");
      fs.writeFileSync(path.join(src, ".git", "HEAD"), "skip", "utf8");
      fs.writeFileSync(path.join(src, "custom-skip", "x.txt"), "skip", "utf8");

      copyCleanDirectory(src, dst, { extraSkip: new Set(["custom-skip"]) });

      assert.equal(fs.readFileSync(path.join(dst, "root.txt"), "utf8"), "root");
      assert.equal(fs.readFileSync(path.join(dst, "keep", "nested", "a.txt"), "utf8"), "nested");
      assert.equal(fs.existsSync(path.join(dst, "node_modules")), false);
      assert.equal(fs.existsSync(path.join(dst, ".git")), false);
      assert.equal(fs.existsSync(path.join(dst, "custom-skip")), false);
    });
  });
});
