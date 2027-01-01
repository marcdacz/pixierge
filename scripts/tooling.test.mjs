import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  snapshot,
  runLogged,
  selection,
  hasPerformanceMeasurement,
} from "./validate.mjs";
import { toolFailureMessage } from "./lint-rust.mjs";

test("fingerprint detects dirty files, untracked files and deletion, but ignores generated evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "pixierge-evidence-"));
  try {
    const git = (...args) =>
      execFileSync("git", args, { cwd: dir, stdio: "pipe" });
    git("init");
    writeFileSync(join(dir, ".gitignore"), "evidence.log\n");
    writeFileSync(join(dir, "source"), "one");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    const first = snapshot(dir).fingerprint;
    writeFileSync(join(dir, "evidence.log"), "result");
    assert.equal(snapshot(dir).fingerprint, first);
    writeFileSync(join(dir, "source"), "two");
    assert.notEqual(snapshot(dir).fingerprint, first);
    writeFileSync(join(dir, "source"), "one");
    assert.equal(snapshot(dir).fingerprint, first);
    writeFileSync(join(dir, "new"), "new");
    assert.notEqual(snapshot(dir).fingerprint, first);
    rmSync(join(dir, "new"));
    rmSync(join(dir, "source"));
    assert.notEqual(snapshot(dir).fingerprint, first);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner saves output and preserves failures and timeouts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pixierge-runner-"));
  try {
    const log = join(dir, "run.log");
    const fail = await runLogged(
      process.execPath,
      ["-e", "console.log('details'); process.exit(7)"],
      { log },
    );
    assert.equal(fail.exitCode, 7);
    assert.match(readFileSync(log, "utf8"), /details/);
    const timeout = await runLogged(
      process.execPath,
      ["-e", "setInterval(()=>{},1000)"],
      { log, timeoutMs: 100 },
    );
    assert.equal(timeout.timedOut, true);
    assert.notEqual(timeout.exitCode, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("performance gates are mandatory in full validation and selectable independently", () => {
  const full = selection(["--full"], "darwin").names;
  assert.ok(full.includes("search-performance"));
  assert.ok(full.includes("thumbnail-performance"));
  assert.ok(full.indexOf("storybook") < full.indexOf("thumbnail-performance"));
  assert.deepEqual(selection(["search-performance"]).names, [
    "search-performance",
  ]);
  assert.deepEqual(selection(["thumbnail-performance"]).names, [
    "storybook",
    "build",
    "thumbnail-performance",
  ]);
  assert.throws(() =>
    selection(["thumbnail-performance", "--pass-with-no-tests"]),
  );
});

test("a performance report must contain real measurements", () => {
  for (const check of ["thumbnail-performance", "search-performance"]) {
    assert.equal(hasPerformanceMeasurement(check, { check }), false);
  }
  assert.equal(
    hasPerformanceMeasurement("thumbnail-performance", {
      check: "thumbnail-performance",
      fixture: { unique: 120 },
      peakDecodes: 2,
      peakThumbnailURLs: 98,
      maxMounted: 79,
      thumbnailWidths: [512],
    }),
    true,
  );
  assert.equal(
    hasPerformanceMeasurement("search-performance", {
      check: "search-performance",
      items: 50_000,
      iterations: 100,
      measurements: [
        { page: "first", p95Ms: 52, budgetMs: 200 },
        { page: "next", p95Ms: 39, budgetMs: 100 },
      ],
    }),
    true,
  );
});

test("validation selects native desktop smoke only on macOS", () => {
  const mac = selection(["--full"], "darwin").names;
  assert.equal(mac.at(-1), "desktop");
  for (const platform of ["linux", "win32"]) {
    assert.deepEqual(selection(["--full"], platform).names, mac.slice(0, -1));
    assert.throws(() => selection(["desktop"], platform), /requires macOS/);
  }
  assert.deepEqual(selection(["desktop"], "darwin"), {
    names: ["desktop"],
    extra: [],
  });
  assert.throws(() => selection(["desktop", "--update-baselines"], "darwin"));
});

test("ordinary validation cannot select the recording configuration", () => {
  assert.throws(() => selection(["demo"]));
  assert.throws(() =>
    selection(["browser", "--config=playwright.demo.config.ts"]),
  );
  assert.throws(() =>
    selection(["browser", "-c", "playwright.demo.config.ts"]),
  );
  assert.deepEqual(selection(["browser", "--grep", "focus"]).extra, [
    "--grep",
    "focus",
  ]);
});

test("demo entry rejects missing consent before doing setup", () => {
  const result = spawnSync(process.execPath, ["scripts/demo.mjs"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Recording not authorised/);
  assert.equal(result.stdout, "");
});

test("browser and demo suites stay isolated and direct demo execution requires consent", () => {
  const cli = join(process.cwd(), "node_modules/@playwright/test/cli.js");
  const cwd = join(process.cwd(), "apps/desktop");
  const invoke = (config, extra, env = process.env) =>
    spawnSync(process.execPath, [cli, "test", "--config", config, ...extra], {
      cwd,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
  const normal = invoke("playwright.config.ts", ["--list"]);
  assert.equal(normal.status, 0, normal.stderr || normal.error?.message);
  assert.match(normal.stdout, /browser\.spec\.ts/);
  assert.doesNotMatch(normal.stdout, /demo\.spec\.ts/);
  const demo = invoke("playwright.demo.config.ts", ["--list"]);
  assert.equal(demo.status, 0, demo.stderr || demo.error?.message);
  assert.match(demo.stdout, /demo\.spec\.ts/);
  assert.doesNotMatch(demo.stdout, /browser\.spec\.ts/);
  const blocked = invoke("playwright.demo.config.ts", [], {
    ...process.env,
    PIXIERGE_RECORDING_APPROVED: "",
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /Recording requires an explicit owner request/);
});

test("tool failure handling for missing rustup and missing components", () => {
  const enoent = {
    error: { code: "ENOENT", message: "spawn rustup ENOENT" },
    status: null,
  };
  const msg = toolFailureMessage(enoent);
  assert.ok(msg);
  assert.match(msg, /rustup/);
  assert.match(
    msg,
    /rustup toolchain install 1\.97\.1 --profile minimal --component clippy/,
  );

  const missingToolchain = {
    error: null,
    status: 1,
    stderr: "error: toolchain '1.97.1' is not installed",
    stdout: "",
  };
  const msg2 = toolFailureMessage(missingToolchain);
  assert.ok(msg2);
  assert.match(
    msg2,
    /rustup toolchain install 1\.97\.1 --profile minimal --component clippy/,
  );

  const missingComponent = {
    error: null,
    status: 1,
    stderr: "error: component 'clippy' is not installed",
    stdout: "",
  };
  const msg3 = toolFailureMessage(missingComponent);
  assert.ok(msg3);
  assert.match(
    msg3,
    /rustup toolchain install 1\.97\.1 --profile minimal --component clippy/,
  );

  const success = {
    error: null,
    status: 0,
    stderr: "",
    stdout:
      '{"reason":"compiler-message","message":{"level":"note","rendered":"ok"}}',
  };
  assert.equal(toolFailureMessage(success), null);
});
