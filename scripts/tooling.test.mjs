import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  mkdirSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, spawnSync } from "node:child_process";
import {
  parseRatio,
  productionLanguage,
  parseChangedLines,
} from "./coverage-policy.mjs";
import { cfgTestRanges, parseLcov } from "./coverage-rust.mjs";
import {
  snapshot,
  runLogged,
  selection,
  hasPerformanceMeasurement,
} from "./validate.mjs";
import { toolFailureMessage } from "./lint-rust.mjs";
import { aggregateFailures } from "./check-aggregate.mjs";

const scriptPath = fileURLToPath(
  new URL("./coverage-policy.mjs", import.meta.url),
);

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), "pixierge-coverage-test-"));

  // Initialize git repo
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });

  // Create initial commit
  writeFileSync(join(dir, ".gitkeep"), "");
  execFileSync("git", ["add", ".gitkeep"], { cwd: dir, stdio: "pipe" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "init",
    ],
    { cwd: dir, stdio: "pipe" },
  );

  // Get base commit SHA
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
  }).trim();

  return { dir, baseCommit };
}

function makeRepoNoMain() {
  const dir = mkdtempSync(join(tmpdir(), "pixierge-coverage-test-"));

  // Initialize with a branch that is not "main" or "origin/main"
  execFileSync("git", ["init", "-b", "work"], { cwd: dir, stdio: "pipe" });

  // Create initial commit
  writeFileSync(join(dir, ".gitkeep"), "");
  execFileSync("git", ["add", ".gitkeep"], { cwd: dir, stdio: "pipe" });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-m",
      "init",
    ],
    { cwd: dir, stdio: "pipe" },
  );

  return { dir };
}

function writePolicy(dir, exceptions = []) {
  writeFileSync(
    join(dir, "coverage-policy.json"),
    JSON.stringify({
      floors: {
        frontend: {
          lines: { minRatio: "9/10" },
          branches: { minRatio: "1864/2316" },
        },
        rust: { lines: { minRatio: "9/10" } },
      },
      exceptions,
    }),
  );
}

function writeFrontendCoverage(dir, fileCoverage = {}, summaryData = {}) {
  const finalPath = join(dir, ".local/coverage/frontend/coverage-final.json");
  const summaryPath = join(
    dir,
    ".local/coverage/frontend/coverage-summary.json",
  );

  mkdirSync(join(dir, ".local/coverage/frontend"), { recursive: true });

  writeFileSync(finalPath, JSON.stringify(fileCoverage));
  writeFileSync(
    summaryPath,
    JSON.stringify({
      total: {
        lines: summaryData.lines || { covered: 2260, total: 2511 },
        branches: summaryData.branches || { covered: 1864, total: 2316 },
      },
    }),
  );
}

function writeRustCoverage(
  dir,
  files = {},
  totals = { covered: 180, total: 180 },
) {
  mkdirSync(join(dir, ".local/coverage/rust"), { recursive: true });
  writeFileSync(
    join(dir, ".local/coverage/rust/coverage-policy.json"),
    JSON.stringify({ files, totals }),
  );
}

function runPolicy(dir, extraArgs = []) {
  const result = spawnSync(process.execPath, [scriptPath, ...extraArgs], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PX_COVERAGE_ROOT: dir },
  });
  return result;
}

function assertReportFile(dir) {
  const reportPath = join(dir, ".local/coverage/policy-report.json");
  assert.ok(existsSync(reportPath), "policy-report.json should exist");
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  assert.ok(report.status);
  assert.ok(report.failures !== undefined);
  return report;
}

test("parseRatio_ValidRationalStrings_ParsesSuccessfully", () => {
  assert.deepEqual(parseRatio("9/10"), { num: 9, den: 10 });
  assert.deepEqual(parseRatio("1864/2316"), { num: 1864, den: 2316 });
  assert.equal(parseRatio("invalid"), null);
  assert.equal(parseRatio("1/0"), null);
  assert.equal(parseRatio(null), null);
});

test("productionLanguage_FrontendAndRustFiles_ReturnsExpectedLanguage", () => {
  assert.equal(
    productionLanguage("apps/desktop/src/component.tsx"),
    "frontend",
  );
  assert.equal(productionLanguage("packages/ui/src/Button.tsx"), "frontend");
  assert.equal(
    productionLanguage("apps/desktop/src-tauri/src/main.rs"),
    "rust",
  );
  assert.equal(productionLanguage("crates/core/src/lib.rs"), "rust");
  assert.equal(productionLanguage("apps/desktop/src/component.test.ts"), null);
  assert.equal(
    productionLanguage("apps/desktop/src/component.stories.ts"),
    null,
  );
  assert.equal(productionLanguage("apps/desktop/src/types.d.ts"), null);
  assert.equal(
    productionLanguage("apps/desktop/src-tauri/src/tests/test.rs"),
    null,
  );
  assert.equal(productionLanguage("search_perf.rs"), null);
});

test("parseChangedLines_ModifiedFiles_ExtractsRanges", () => {
  const diffText = `diff --git a/apps/desktop/src/component.tsx b/apps/desktop/src/component.tsx
index 1234567..abcdefg 100644
--- a/apps/desktop/src/component.tsx
+++ b/apps/desktop/src/component.tsx
@@ -10,2 +10,3 @@
 +// new comment
  function existing() {
    return 42;
@@ -25,1 +26,2 @@
 +// another change
  return value;
`;

  const result = parseChangedLines(diffText);
  assert.equal(result.length, 2);

  assert.equal(result[0].path, "apps/desktop/src/component.tsx");
  assert.equal(result[0].start, 10);
  assert.equal(result[0].end, 12);

  assert.equal(result[1].path, "apps/desktop/src/component.tsx");
  assert.equal(result[1].start, 26);
  assert.equal(result[1].end, 27);
});

test("parseChangedLines_NewFile_ExtractsRanges", () => {
  const diffText = `diff --git a/apps/desktop/src/newfile.ts b/apps/desktop/src/newfile.ts
new file mode 100644
--- /dev/null
+++ b/apps/desktop/src/newfile.ts
@@ -0,0 +1,5 @@
+import React from "react";
+export function Test() {
+  return <div>test</div>;
+}
`;

  const result = parseChangedLines(diffText);
  assert.equal(result.length, 1);
  assert.equal(result[0].path, "apps/desktop/src/newfile.ts");
  assert.equal(result[0].start, 1);
  assert.equal(result[0].end, 5);
});

test("parseChangedLines_DeletedFiles_ReturnsEmptyResult", () => {
  const diffText = `diff --git a/apps/desktop/src/deleted.ts b/apps/desktop/src/deleted.ts
deleted file mode 100644
--- a/apps/desktop/src/deleted.ts
+++ /dev/null
@@ -1,10 +0,0 @@
-line1
-line2
-line3
`;

  const result = parseChangedLines(diffText);
  assert.equal(result.length, 0);
});

test("coveragePolicy_ExactNinetyPercent_Passes", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    // Create a file with 20 lines
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Coverage: 18 of 20 lines covered, lines 19-20 uncovered (zero count)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 20; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 18 ? 1 : 0; // Lines 19,20 have count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /coverage PASS/);

    const report = assertReportFile(dir);
    assert.equal(report.status, "passed");
    assert.equal(report.languages.frontend.changed.covered, 18);
    assert.equal(report.languages.frontend.changed.total, 20);
    assert.equal(report.languages.frontend.changed.uncoveredLines.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_NineteenOfTwentyChangedLines_Passes", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Coverage: 19 of 20 lines covered, line 20 uncovered (zero count)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 20; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 19 ? 1 : 0; // Line 20 has count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /coverage PASS/);

    const report = assertReportFile(dir);
    assert.equal(report.status, "passed");
    assert.equal(report.languages.frontend.changed.covered, 19);
    assert.equal(report.languages.frontend.changed.total, 20);
    assert.equal(report.languages.frontend.changed.uncoveredLines.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_SeventeenOfTwentyChangedLines_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Coverage: 17 of 20 covered, lines 18-20 uncovered (zero count)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 20; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 17 ? 1 : 0; // Lines 18,19,20 have count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /coverage FAIL/);
    assert.match(result.stdout, /Uncovered changed lines/);

    const report = assertReportFile(dir);
    assert.equal(report.status, "failed");
    assert.equal(report.languages.frontend.changed.covered, 17);
    assert.equal(report.languages.frontend.changed.total, 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_CommentOnlyChange_PassesWithZeroEligible", () => {
  const { dir } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });

    // Create and commit the original file first
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Capture the base SHA after the file is committed
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

    // Add a comment-only change (line 1 becomes comment, rest shifts)
    const modifiedContent = "// new comment\n" + content;
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), modifiedContent);

    // Coverage only has the original 10 lines, not the new comment (lines 2-11)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 2 } }; // Offset by 1 due to added comment
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /0 coverable changed lines/);

    const report = assertReportFile(dir);
    assert.equal(report.status, "passed");
    assert.equal(report.languages.frontend.changed.zeroEligible, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_UntrackedNewFileBelowFloor_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    // Create untracked file with production code
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 20 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/newfile.tsx"), content);
    // Don't commit - it stays untracked

    // 17 covered, lines 18-20 uncovered (zero count)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 20; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 17 ? 1 : 0; // Lines 18,19,20 have count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/newfile.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /coverage FAIL/);

    const report = assertReportFile(dir);
    assert.equal(report.languages.frontend.changed.total, 20);
    assert.equal(report.languages.frontend.changed.covered, 17);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_FrontendLinesBelowFloor_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    // Frontend lines: 2259/2511 (fails 9/10 floor)
    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2259, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /frontend lines.*below floor/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_FrontendBranchesBelowFloor_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    // Frontend branches: 1863/2316 (fails 1864/2316 floor)
    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1863, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /frontend branches.*below floor/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_RustTotalsBelowFloor_FailsEvenWhenFrontendPasses", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    // Rust totals: 899/1000 (fails 9/10 floor)
    writeRustCoverage(dir, {}, { covered: 899, total: 1000 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /rust lines.*below floor/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_RustTotalsExactNinetyPercent_Passes", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    // Rust totals: 900/1000 (passes 9/10 floor)
    writeRustCoverage(dir, {}, { covered: 900, total: 1000 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /coverage PASS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_ActiveException_PassesWithExceptionsApplied", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Lines 1-9 covered, line 10 uncovered (zero count statement)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 9 ? 1 : 0; // Line 10 has count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );

    const report = assertReportFile(dir);
    assert.equal(report.status, "passed");
    assert.equal(report.languages.frontend.changed.total, 9); // Line 10 excluded
    assert.equal(report.exceptionsApplied.length, 1);
    assert.equal(report.exceptionsApplied[0].line, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_ExceptionForDifferentLine_StillFails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Lines 1-8 covered, lines 9-10 uncovered (zero count statements)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 8 ? 1 : 0; // Lines 9,10 have count 0
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Exception for line 9, but line 10 is still uncovered
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [9],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stdout, /coverage FAIL/);

    const report = assertReportFile(dir);
    assert.equal(report.languages.frontend.changed.total, 9);
    assert.equal(report.languages.frontend.changed.covered, 8);
    const uncoveredLines = report.languages.frontend.changed.uncoveredLines;
    assert.equal(uncoveredLines.length, 1);
    assert.equal(uncoveredLines[0].line, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_CoveredLineWithException_NotRecordedInExceptionsApplied", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }
    // All lines covered including line 10

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Exception for line 10, but it's covered
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 0);

    const report = assertReportFile(dir);
    assert.equal(report.exceptionsApplied.length, 0); // Covered line not recorded
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_ExpiredException_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2020-01-01", // Expired
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Expired exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_InvalidException_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Invalid exception: missing followUp
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        // missing followUp
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_ExceptionPathLanguageMismatch_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Exception declares rust but path is frontend
    const exceptions = [
      {
        language: "rust", // Wrong - path is frontend
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid exception.*language mismatch/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_FrontendOnlyWithoutRustReport_Passes", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    // No rust coverage written
    writePolicy(dir);

    const result = runPolicy(dir, [
      "--language",
      "frontend",
      "--base",
      baseCommit,
    ]);

    assert.equal(
      result.status,
      0,
      `Expected pass:\n${result.stdout}\n${result.stderr}`,
    );
    assert.match(result.stdout, /coverage PASS/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_RustOnlyWithoutRustReport_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    writeFrontendCoverage(dir, {}, {});
    // No rust coverage written
    writePolicy(dir);

    const result = runPolicy(dir, ["--language", "rust", "--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Rust coverage policy report missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_InvalidLanguage_ExitsWithOne", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    writeFrontendCoverage(dir, {}, {});
    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, [
      "--language",
      "invalid",
      "--base",
      baseCommit,
    ]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid language parameter/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_MissingConfiguration_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    writeFrontendCoverage(dir, {}, {});
    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    // No policy written

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Coverage policy configuration missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_MissingFrontendReport_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, ".local/coverage/rust"), { recursive: true });
    writeFileSync(
      join(dir, ".local/coverage/rust/coverage-policy.json"),
      JSON.stringify({ files: {}, totals: { covered: 180, total: 180 } }),
    );
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Frontend coverage report missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_MissingBaseReference_Fails", () => {
  const { dir } = makeRepoNoMain();
  try {
    writeFrontendCoverage(dir, {}, {});
    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, []);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /No base reference found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_RenameWithEdits_AttributesUncoveredLinesToNewPath", () => {
  const { dir } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });

    // Commit file under old path
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/old.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/old.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add old",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Capture base after old file commit
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

    // Rename and modify one line to be uncovered
    execFileSync(
      "git",
      ["mv", "apps/desktop/src/old.tsx", "apps/desktop/src/new.tsx"],
      { cwd: dir, stdio: "pipe" },
    );
    const modifiedLines = Array.from({ length: 10 }, (_, i) => `line${i + 1}`);
    modifiedLines[9] = "// uncovered"; // line 10 uncovered
    writeFileSync(
      join(dir, "apps/desktop/src/new.tsx"),
      modifiedLines.join("\n") + "\n",
    );

    // Coverage map for new path: lines 1-9 covered, line 10 uncovered (count 0)
    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 9 ? 1 : 0;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/new.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      1,
      `Expected fail:\n${result.stdout}\n${result.stderr}`,
    );

    const report = assertReportFile(dir);
    const uncoveredLines = report.languages.frontend.changed.uncoveredLines;
    assert.equal(uncoveredLines.length, 1);
    assert.equal(uncoveredLines[0].path, "apps/desktop/src/new.tsx");
    assert.equal(uncoveredLines[0].line, 10);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_FileDeletion_DoesNotHideOtherChanges", () => {
  const { dir } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });

    // Commit two files
    const content1 =
      Array.from({ length: 5 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/deleted.tsx"), content1);
    const content2 =
      Array.from({ length: 5 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/kept.tsx"), content2);
    execFileSync(
      "git",
      ["add", "apps/desktop/src/deleted.tsx", "apps/desktop/src/kept.tsx"],
      { cwd: dir, stdio: "pipe" },
    );
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add both",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    // Capture base
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: dir,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

    // Delete first file
    execFileSync("git", ["rm", "apps/desktop/src/deleted.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });

    // Modify second file: line 5 uncovered
    const modifiedLines = Array.from({ length: 5 }, (_, i) => `line${i + 1}`);
    modifiedLines[4] = "// uncovered";
    writeFileSync(
      join(dir, "apps/desktop/src/kept.tsx"),
      modifiedLines.join("\n") + "\n",
    );

    // Coverage for kept.tsx: lines 1-4 covered, line 5 uncovered
    const statements = {};
    const counts = {};
    for (let i = 0; i < 5; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = i < 4 ? 1 : 0;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/kept.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });
    writePolicy(dir);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(
      result.status,
      1,
      `Expected fail:\n${result.stdout}\n${result.stderr}`,
    );

    const report = assertReportFile(dir);
    const uncoveredLines = report.languages.frontend.changed.uncoveredLines;
    // Only kept.tsx should appear, not deleted.tsx
    const paths = [...new Set(uncoveredLines.map((l) => l.path))];
    assert.deepEqual(paths, ["apps/desktop/src/kept.tsx"]);
    assert.equal(uncoveredLines.length, 1);
    assert.equal(uncoveredLines[0].line, 5);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_BlankReasonException_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Invalid exception: blank reason
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "   ",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_MissingFollowUpException_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Invalid exception: missing followUp
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        approvedBy: "Owner",
        expires: "2030-12-31",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("coveragePolicy_InvalidCalendarDateException_Fails", () => {
  const { dir, baseCommit } = makeRepo();
  try {
    mkdirSync(join(dir, "apps/desktop/src"), { recursive: true });
    const content =
      Array.from({ length: 10 }, (_, i) => `line${i + 1}`).join("\n") + "\n";
    writeFileSync(join(dir, "apps/desktop/src/test.tsx"), content);
    execFileSync("git", ["add", "apps/desktop/src/test.tsx"], {
      cwd: dir,
      stdio: "pipe",
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-m",
        "add file",
      ],
      { cwd: dir, stdio: "pipe" },
    );

    const statements = {};
    const counts = {};
    for (let i = 0; i < 10; i++) {
      statements[i] = { start: { line: i + 1 } };
      counts[i] = 1;
    }

    writeFrontendCoverage(
      dir,
      {
        [resolve(dir, "apps/desktop/src/test.tsx")]: {
          statementMap: statements,
          s: counts,
        },
      },
      {
        lines: { covered: 2260, total: 2511 },
        branches: { covered: 1864, total: 2316 },
      },
    );

    writeRustCoverage(dir, {}, { covered: 180, total: 180 });

    // Invalid exception: 2026-02-30 is not a real date
    const exceptions = [
      {
        language: "frontend",
        path: "apps/desktop/src/test.tsx",
        lines: [10],
        reason: "Legacy code",
        followUp: "FOLLOW-UP-1",
        approvedBy: "Owner",
        expires: "2026-02-30",
      },
    ];

    writePolicy(dir, exceptions);

    const result = runPolicy(dir, ["--base", baseCommit]);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid exception/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cfgTestRanges_StringWithCommentLikeCharacters_HandlesCorrectly", () => {
  const source = `
pub fn test() {
    let path = "a//b";
    let comment = "/* { not a comment } */";
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_parse() {
        let broken = ["a//b", "./a"];
        for item in broken {
            assert!(item.contains("//"));
        }

        let multiline = "line1
line2";

        /* block comment with braces { */
    }
}
`;

  const ranges = cfgTestRanges(source);
  assert.ok(ranges.length >= 1, "Should find at least one range");
  // Should start at the #[cfg(test)] line
  assert.equal(ranges[0][0], 7); // starts at #[cfg(test)]
  assert.ok(ranges[0][1] >= 18); // ends at or after the closing brace
});

test("cfgTestRanges_FakeAttributesInStringsAndComments_Ignored", () => {
  const source = `
pub fn example() {
    let attr_str = "#[cfg(test)]";
    // #[cfg(test)] in comment
    /* #[cfg(test)] in block comment */
}

#[cfg(test)]
mod tests {
    #[test]
    fn real_test() {
        assert!(true);
    }
}
`;

  const ranges = cfgTestRanges(source);
  // Should only match the real attribute, not the ones in strings/comments
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0][0], 8); // starts at line 8 (the real #[cfg(test)])
});

test("cfgTestRanges_PubFnAndModWithCfgTest_HandledCorrectly", () => {
  const source = `
fn helper() {}

#[cfg(test)]
pub fn test_helper() {
    assert!(true);
}

#[cfg(test)]
pub mod test_module {
    pub fn inner() {}
}
`;

  const ranges = cfgTestRanges(source);
  assert.equal(ranges.length, 2);
  assert.equal(ranges[0][0], 4); // first #[cfg(test)]
  assert.equal(ranges[0][1], 7); // ends at line 7
  assert.equal(ranges[1][0], 9); // second #[cfg(test)]
  assert.ok(ranges[1][1] >= 12); // ends at or after line 12
});

test("cfgTestRanges_InnerAttributes_HandledCorrectly", () => {
  const source = `
#![cfg_attr(debug_assertions, allow(dead_code))]
#![deny(warnings)]

fn main() {}

#[cfg(test)]
mod tests {
    #[test]
    fn test_inner() {
        assert!(true);
    }
}
`;

  const ranges = cfgTestRanges(source);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0][0], 7); // starts at #[cfg(test)]
  assert.ok(ranges[0][1] >= 12); // ends at or after closing brace
});

test("cfgTestRanges_SemicolonItemForm_HandledCorrectly", () => {
  const source = `
#[cfg(test)]
mod search_perf;

fn helper() {}

#[cfg(test)]
mod tests {
    #[test]
    fn test_something() {
        assert!(true);
    }
}
`;

  const ranges = cfgTestRanges(source);
  assert.equal(ranges.length, 2);
  assert.deepEqual(ranges[0], [2, 3]); // mod search_perf; line 2-3
  assert.deepEqual(ranges[1], [7, 13]); // mod tests block
});

test("cfgTestRanges_RawStringsWithHashTerminators_HandledCorrectly", () => {
  const source = `
pub fn create_table() {
    let schema = r#"
        CREATE TABLE test (
            id INTEGER PRIMARY KEY,
            data TEXT
        )
    "#;

    let query = r##"SELECT * FROM test WHERE id = {}"##;
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_raw_strings() {
        let sql = r#"{"key": "value"}"#;
        assert!(sql.contains("{"));
    }
}
`;

  const ranges = cfgTestRanges(source);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0][0], 13); // starts at #[cfg(test)]
  assert.ok(ranges[0][1] >= 18); // ends at or after closing brace
});

test("cfgTestRanges_NestedBlockCommentsWithBraces_HandledCorrectly", () => {
  const source = `
fn main() {
    /* outer comment /* inner comment with { brace } */ still outer { */
    println!("test");
}

#[cfg(test)]
mod tests {
    /* comment with /* nested */ and { braces */
    #[test]
    fn test_nested() {
        assert!(true);
    }
}
`;

  const ranges = cfgTestRanges(source);
  assert.equal(ranges.length, 1);
  assert.equal(ranges[0][0], 7); // starts at #[cfg(test)]
  assert.ok(ranges[0][1] >= 13); // ends at or after closing brace
});

test("aggregateFailures_AllRequiredChildrenSucceeded_ReturnsEmpty", () => {
  assert.deepEqual(
    aggregateFailures(
      { search: { result: "success" }, thumbnails: { result: "success" } },
      ["search", "thumbnails"],
    ),
    [],
  );
});

test("aggregateFailures_FailedCancelledSkippedOrMissingChild_ReportsFailure", () => {
  const needs = {
    failed: { result: "failure" },
    cancelled: { result: "cancelled" },
    skipped: { result: "skipped" },
  };
  assert.deepEqual(
    aggregateFailures(needs, ["failed", "cancelled", "skipped", "missing"]),
    [
      "failed: failure",
      "cancelled: cancelled",
      "skipped: skipped",
      "missing: missing",
    ],
  );
});

test("toolFailureMessage_MissingRustupAndComponents_ReportsActionableErrors", () => {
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
