import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createPalette } from "../src/banner.mjs";
import { confirmPrompt, selectPrompt, textPrompt } from "../src/prompts.mjs";

const plainColor = createPalette(false);

function makeStreamPair(lines = []) {
  const input = new PassThrough();
  const output = new PassThrough();
  let captured = "";
  output.on("data", (chunk) => {
    captured += chunk.toString("utf8");
  });
  for (const line of lines) {
    input.write(`${line}\n`);
  }
  return {
    input,
    output,
    getOutput: () => captured,
  };
}

describe("prompts module", () => {
  describe("textPrompt", () => {
    it("returns trimmed user input", async () => {
      const { input, output, getOutput } = makeStreamPair(["  acme-platform  "]);
      const result = await textPrompt({
        message: "Project directory",
        defaultValue: "my-app",
        input,
        output,
        color: plainColor,
      });
      assert.equal(result, "acme-platform");
      assert.ok(getOutput().includes("Project directory (my-app): "));
    });

    it("falls back to defaultValue on empty input and omits hint when defaultValue is empty", async () => {
      const pair1 = makeStreamPair(["   "]);
      const res1 = await textPrompt({
        message: "Directory",
        defaultValue: "fallback-dir",
        input: pair1.input,
        output: pair1.output,
        color: plainColor,
      });
      assert.equal(res1, "fallback-dir");

      const pair2 = makeStreamPair(["typed"]);
      const res2 = await textPrompt({
        message: "Name",
        input: pair2.input,
        output: pair2.output,
        color: plainColor,
      });
      assert.equal(res2, "typed");
      assert.ok(!pair2.getOutput().includes("()"));
    });
  });

  describe("confirmPrompt", () => {
    it("respects defaultValue on empty input", async () => {
      const p1 = makeStreamPair([""]);
      assert.equal(
        await confirmPrompt({
          message: "Include UI?",
          defaultValue: true,
          input: p1.input,
          output: p1.output,
          color: plainColor,
        }),
        true,
      );
      assert.ok(p1.getOutput().includes("(Y/n)"));

      const p2 = makeStreamPair([""]);
      assert.equal(
        await confirmPrompt({
          message: "Include UI?",
          defaultValue: false,
          input: p2.input,
          output: p2.output,
          color: plainColor,
        }),
        false,
      );
      assert.ok(p2.getOutput().includes("(y/N)"));
    });

    it("parses affirmative and negative answers", async () => {
      for (const yesVal of ["y", "Y", "yes", "YES", "true", "1"]) {
        const { input, output } = makeStreamPair([yesVal]);
        const ans = await confirmPrompt({
          message: "Proceed?",
          defaultValue: false,
          input,
          output,
          color: plainColor,
        });
        assert.equal(ans, true, `Expected '${yesVal}' to be true`);
      }

      for (const noVal of ["n", "no", "false", "0", "nope"]) {
        const { input, output } = makeStreamPair([noVal]);
        const ans = await confirmPrompt({
          message: "Proceed?",
          defaultValue: true,
          input,
          output,
          color: plainColor,
        });
        assert.equal(ans, false, `Expected '${noVal}' to be false`);
      }
    });
  });

  describe("selectPrompt (non-TTY fallback)", () => {
    const options = [
      { value: "dotnet", label: ".NET 11", hint: "C# 15" },
      { value: "rust", label: "Rust", hint: "Axum" },
      { value: "go", label: "Go 1.24" },
    ];

    it("selects by 1-based index", async () => {
      const { input, output, getOutput } = makeStreamPair(["2"]);
      const result = await selectPrompt({
        message: "Choose runtime",
        options,
        initialIndex: 0,
        input,
        output,
        color: plainColor,
      });
      assert.equal(result, "rust");
      assert.ok(getOutput().includes("* [1] .NET 11 — C# 15"));
      assert.ok(getOutput().includes("[3] Go 1.24\n"));
    });

    it("selects by option value (case-insensitive)", async () => {
      const { input, output } = makeStreamPair(["GO"]);
      const result = await selectPrompt({
        message: "Choose runtime",
        options,
        initialIndex: 0,
        input,
        output,
        color: plainColor,
      });
      assert.equal(result, "go");
    });

    it("falls back to initialIndex on empty or invalid input", async () => {
      const p1 = makeStreamPair([""]);
      assert.equal(
        await selectPrompt({
          message: "Choose runtime",
          options,
          initialIndex: 1,
          input: p1.input,
          output: p1.output,
          color: plainColor,
        }),
        "rust",
      );

      const p2 = makeStreamPair(["99"]);
      assert.equal(
        await selectPrompt({
          message: "Choose runtime",
          options,
          initialIndex: 2,
          input: p2.input,
          output: p2.output,
          color: plainColor,
        }),
        "go",
      );
    });
  });

  describe("selectPrompt (interactive TTY raw mode)", () => {
    const options = [
      { value: "dotnet", label: ".NET 11", hint: "C# 15" },
      { value: "rust", label: "Rust", hint: "Axum" },
      { value: "go", label: "Go 1.24" },
    ];

    function makeTtyPair() {
      const input = new PassThrough();
      const output = new PassThrough();
      const rawModeCalls = [];
      input.isTTY = true;
      input.setRawMode = (flag) => {
        rawModeCalls.push(flag);
        return input;
      };
      let captured = "";
      output.on("data", (chunk) => {
        captured += chunk.toString("utf8");
      });
      return { input, output, rawModeCalls, getOutput: () => captured };
    }

    it("navigates with up/down/j/k keys, wraps around, ignores unknown/null keys, and selects on return", async () => {
      const { input, output, rawModeCalls, getOutput } = makeTtyPair();
      const promise = selectPrompt({
        message: "Pick runtime",
        options,
        initialIndex: 0,
        input,
        output,
        color: plainColor,
      });

      // Null key and unrelated key are ignored
      input.emit("keypress", "", undefined);
      input.emit("keypress", "x", { name: "x" });
      // Move down twice (0 -> 1 -> 2), then down again wraps to 0, then j -> 1, k -> 0, up wraps to 2
      input.emit("keypress", "", { name: "down" });
      input.emit("keypress", "j", { name: "j" });
      input.emit("keypress", "", { name: "down" });
      input.emit("keypress", "j", { name: "j" });
      input.emit("keypress", "k", { name: "k" });
      input.emit("keypress", "", { name: "up" });
      input.emit("keypress", "\r", { name: "return" });

      const selected = await promise;
      assert.equal(selected, "go");
      assert.deepEqual(rawModeCalls, [true, false]);
      assert.ok(getOutput().includes("✔ Pick runtime Go 1.24"));
    });

    it("selects on 'enter' key as well", async () => {
      const { input, output, rawModeCalls } = makeTtyPair();
      const promise = selectPrompt({
        message: "Pick runtime",
        options,
        initialIndex: 1,
        input,
        output,
        color: plainColor,
      });

      input.emit("keypress", "\n", { name: "enter" });
      const selected = await promise;
      assert.equal(selected, "rust");
      assert.deepEqual(rawModeCalls, [true, false]);
    });

    it("rejects with cancellation error on Ctrl+C and restores raw mode", async () => {
      const { input, output, rawModeCalls } = makeTtyPair();
      const promise = selectPrompt({
        message: "Pick runtime",
        options,
        initialIndex: 0,
        input,
        output,
        color: plainColor,
      });

      input.emit("keypress", "\x03", { name: "c", ctrl: true });
      await assert.rejects(promise, /Cancelled by user/);
      assert.deepEqual(rawModeCalls, [true, false]);
    });
  });
});
