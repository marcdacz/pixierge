#!/usr/bin/env node

/**
 * Coverage policy gate for PX-18-T01.
 * Validates production code coverage against approved floors and exception rules.
 */

import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

const moduleRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * Parse a rational string like "9/10" into { num, den } integers.
 * Returns null if invalid.
 */
export function parseRatio(ratioStr) {
  if (typeof ratioStr !== "string") return null;
  const match = ratioStr.match(/^(\d+)\/(\d+)$/);
  if (!match) return null;
  const num = parseInt(match[1], 10);
  const den = parseInt(match[2], 10);
  if (isNaN(num) || isNaN(den) || den === 0) return null;
  return { num, den };
}

/**
 * Determine production language from file path.
 * Returns "frontend", "rust", or null.
 */
export function productionLanguage(path) {
  if (!path || typeof path !== "string") return null;

  // Frontend patterns
  if (
    path.match(/^apps\/desktop\/src\/.*\.(ts|tsx)$/) ||
    path.match(/^packages\/ui\/src\/.*\.(ts|tsx)$/)
  ) {
    // Exclude test, stories, type definitions, test-setup, fixtures
    if (
      path.includes(".test.") ||
      path.includes(".stories.") ||
      path.endsWith(".d.ts") ||
      path.includes("test-setup.ts") ||
      path.includes("fixtures.ts")
    ) {
      return null;
    }
    return "frontend";
  }

  // Rust patterns
  if (
    path.match(/^apps\/desktop\/src-tauri\/src\/.*\.rs$/) ||
    path.match(/^crates\/.*\/src\/.*\.rs$/)
  ) {
    // Exclude tests/ and search_perf.rs
    if (path.includes("/tests/") || path.includes("search_perf.rs")) {
      return null;
    }
    return "rust";
  }

  return null;
}

/**
 * Parse unified diff text to extract changed line ranges.
 * Returns array of { path, start, end } for ALL hunks in new and modified files.
 */
export function parseChangedLines(diffText) {
  if (!diffText || typeof diffText !== "string") return [];

  const changes = [];
  const lines = diffText.split("\n");
  let currentFile = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Detect file headers
    if (line.startsWith("diff --git")) {
      const match = line.match(/diff --git a\/(.+?) b\/(.+)/);
      if (match) {
        currentFile = match[2];
      }
      continue;
    }

    // Detect deleted file (skip this file entirely)
    if (line.startsWith("deleted file mode")) {
      currentFile = null;
      continue;
    }

    // Detect deleted file via /dev/null
    if (line.startsWith("+++ /dev/null")) {
      currentFile = null;
      continue;
    }

    // Detect hunk header - extract new file line ranges
    if (line.startsWith("@@") && currentFile) {
      const match = line.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (match) {
        const start = parseInt(match[1], 10);
        const count = match[2] ? parseInt(match[2], 10) : 1;
        changes.push({
          path: currentFile,
          start: start,
          end: start + count - 1,
        });
      }
    }

    // Handle no newline at end of file - ignore it
    if (line.startsWith("\\ No newline")) {
      continue;
    }
  }

  return changes;
}

/**
 * Extract all changed line numbers from file changes.
 */
function expandChangedLines(changes) {
  const lineMap = new Map();

  for (const change of changes) {
    if (!lineMap.has(change.path)) {
      lineMap.set(change.path, []);
    }
    const lines = lineMap.get(change.path);
    for (let line = change.start; line <= change.end; line++) {
      lines.push(line);
    }
  }

  return lineMap;
}

/**
 * Load coverage policy configuration.
 */
function loadCoveragePolicy(root) {
  const configPath = resolve(root, "coverage-policy.json");
  if (!existsSync(configPath)) {
    return null;
  }

  try {
    const content = readFileSync(configPath, "utf8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Check if an exception is expired.
 */
function isExpired(expires) {
  if (!expires || typeof expires !== "string") return true;
  const today = new Date().toISOString().split("T")[0];
  return expires < today;
}

/**
 * Validate calendar date is valid and roundtrips.
 */
function isValidCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const date = new Date(dateStr + "T00:00:00Z");
  if (isNaN(date.getTime())) return false;
  // Check roundtrip
  const roundtrip = date.toISOString().split("T")[0];
  return roundtrip === dateStr;
}

/**
 * Validate exception structure.
 * Returns error message or null if valid.
 */
function validateException(exception, language, path) {
  if (!exception || typeof exception !== "object") {
    return "Exception must be an object";
  }

  if (
    !exception.language ||
    !["frontend", "rust"].includes(exception.language)
  ) {
    return "Exception language must be 'frontend' or 'rust'";
  }

  if (!exception.path || typeof exception.path !== "string") {
    return "Exception path must be a string";
  }

  // Validate path matches declared language
  const pathLang = productionLanguage(exception.path);
  if (pathLang !== exception.language) {
    return `Exception path language mismatch: path is ${pathLang || "unknown"} but language is ${exception.language}`;
  }

  if (
    !Array.isArray(exception.lines) ||
    exception.lines.length === 0 ||
    !exception.lines.every((l) => Number.isInteger(l) && l > 0)
  ) {
    return "Exception lines must be a non-empty array of positive integers";
  }

  if (
    !exception.reason ||
    typeof exception.reason !== "string" ||
    exception.reason.trim() === ""
  ) {
    return "Exception reason must be a non-empty string";
  }

  if (
    !exception.followUp ||
    typeof exception.followUp !== "string" ||
    exception.followUp.trim() === ""
  ) {
    return "Exception followUp must be a non-empty string";
  }

  if (
    !exception.approvedBy ||
    typeof exception.approvedBy !== "string" ||
    exception.approvedBy.trim() === ""
  ) {
    return "Exception approvedBy must be a non-empty string";
  }

  if (!exception.expires || !isValidCalendarDate(exception.expires)) {
    return "Exception expires must be a valid YYYY-MM-DD date";
  }

  return null;
}

/**
 * Load frontend coverage data once per evaluation.
 * Returns Map of path -> Map of line -> count, or null if missing.
 */
function loadFrontendCoverage(root) {
  const coveragePath = resolve(
    root,
    ".local/coverage/frontend/coverage-final.json",
  );
  if (!existsSync(coveragePath)) {
    return null;
  }

  try {
    const content = readFileSync(coveragePath, "utf8");
    const coverage = JSON.parse(content);
    const result = new Map();

    for (const [absPath, fileData] of Object.entries(coverage)) {
      if (!fileData.statementMap) continue;

      // Convert absolute path to relative to root
      const relPath = relative(root, absPath).replace(/\\/g, "/");

      const lineMap = new Map();
      const statements = fileData.statementMap || {};
      const counts = fileData.s || {};

      for (const [stmtId, stmt] of Object.entries(statements)) {
        if (stmt.start && stmt.start.line) {
          const line = stmt.start.line;
          const count = counts[stmtId] || 0;

          // If any statement starting on this line has count > 0, line is covered
          const existingCount = lineMap.get(line) || 0;
          lineMap.set(line, Math.max(existingCount, count));
        }
      }

      if (lineMap.size > 0) {
        result.set(relPath, lineMap);
      }
    }

    return result;
  } catch {
    return null;
  }
}

/**
 * Load frontend coverage summary totals.
 */
function loadFrontendSummary(root) {
  const summaryPath = resolve(
    root,
    ".local/coverage/frontend/coverage-summary.json",
  );
  if (!existsSync(summaryPath)) {
    return null;
  }

  try {
    const content = readFileSync(summaryPath, "utf8");
    const summary = JSON.parse(content);

    // The total is usually under a special key
    const total = summary.total || summary;
    if (
      !total.lines ||
      total.lines.covered === undefined ||
      total.lines.total === undefined ||
      !total.branches ||
      total.branches.covered === undefined ||
      total.branches.total === undefined
    ) {
      return null;
    }
    return {
      lines: total.lines.covered,
      linesTotal: total.lines.total,
      branches: total.branches.covered,
      branchesTotal: total.branches.total,
    };
  } catch {
    return null;
  }
}

/**
 * Load Rust coverage policy report.
 */
function loadRustCoverage(root) {
  const policyPath = resolve(root, ".local/coverage/rust/coverage-policy.json");
  if (!existsSync(policyPath)) {
    return null;
  }

  try {
    const content = readFileSync(policyPath, "utf8");
    const policy = JSON.parse(content);
    if (!policy.files || !policy.totals) return null;
    return policy;
  } catch {
    return null;
  }
}

/**
 * Check if a Rust line is covered.
 */
function isRustLineCovered(rustCoverage, path, line) {
  if (!rustCoverage || !rustCoverage.files) return false;

  const fileData = rustCoverage.files[path];
  if (!fileData || !fileData.lines) return false;

  const count = fileData.lines[line];
  return count !== undefined && count > 0;
}

/**
 * Get merge base between HEAD and a reference.
 */
function getMergeBase(root, baseRef) {
  try {
    const result = spawnSync("git", ["merge-base", baseRef, "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
    });

    if (result.status !== 0) return null;
    return result.stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Get git diff between merge base and working tree (includes staged and unstaged changes).
 */
function getGitDiff(root, mergeBase) {
  try {
    const result = spawnSync(
      "git",
      ["diff", "--unified=0", "--find-renames", mergeBase],
      {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
        maxBuffer: 10 * 1024 * 1024, // 10MB
      },
    );

    if (result.status !== 0) return null;
    return result.stdout;
  } catch {
    return null;
  }
}

/**
 * Get untracked files.
 */
function getUntrackedFiles(root) {
  try {
    const result = spawnSync(
      "git",
      ["ls-files", "--others", "--exclude-standard"],
      {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
      },
    );

    if (result.status !== 0) return [];
    return result.stdout.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Read file and return all line numbers as changed.
 */
function readFileAllLines(root, filePath) {
  try {
    const fullPath = resolve(root, filePath);
    if (!existsSync(fullPath)) return [];

    const content = readFileSync(fullPath, "utf8");
    const lines = content.split("\n");
    return Array.from({ length: lines.length }, (_, i) => i + 1);
  } catch {
    return [];
  }
}

/**
 * Calculate percentage from numerator and denominator.
 */
function percent(covered, total) {
  if (total === 0) return 0;
  return (covered / total) * 100;
}

/**
 * Format percentage to 2 decimal places.
 */
function formatPercent(value) {
  return value.toFixed(2);
}

/**
 * Check if a rational floor is met.
 * Returns { pass, covered, total, percent, floor }
 */
function checkFloor(covered, total, ratioStr) {
  const ratio = parseRatio(ratioStr);
  if (!ratio) {
    return {
      pass: false,
      covered,
      total,
      percent: 0,
      floor: ratioStr,
      error: "Invalid ratio",
    };
  }

  // Exact comparison: covered * den >= num * total
  const pass = covered * ratio.den >= ratio.num * total;
  const pct = percent(covered, total);

  return { pass, covered, total, percent: pct, floor: ratioStr };
}

/**
 * Main evaluation logic.
 */
function evaluateCoverage(root, options = {}) {
  const {
    language = "all",
    baseRef = null,
    coveragePolicy: providedPolicy = null,
    frontendCoverage: providedFrontend = null,
    frontendSummary: providedSummary = null,
    rustCoverage: providedRust = null,
  } = options;

  const failures = [];
  const languages = {};
  const exceptionsApplied = [];

  // Validate language parameter
  if (!["all", "frontend", "rust"].includes(language)) {
    return {
      status: "failed",
      failures: [
        `Invalid language parameter: ${language}. Must be all, frontend, or rust`,
      ],
      languages: {},
      exceptionsApplied: [],
    };
  }

  // Load config if not provided
  let coveragePolicy = providedPolicy;
  if (!coveragePolicy) {
    coveragePolicy = loadCoveragePolicy(root);
  }

  if (!coveragePolicy) {
    return {
      status: "failed",
      failures: ["Coverage policy configuration missing"],
      languages: {},
      exceptionsApplied: [],
    };
  }

  // Validate exceptions
  const exceptions = coveragePolicy.exceptions || [];
  for (const exception of exceptions) {
    const error = validateException(
      exception,
      exception.language,
      exception.path,
    );
    if (error) {
      failures.push(`Invalid exception: ${error}`);
      continue;
    }

    if (isExpired(exception.expires)) {
      failures.push(
        `Expired exception: ${exception.path} lines ${exception.lines.join(",")} expired on ${exception.expires}`,
      );
    }
  }

  if (failures.length > 0) {
    return {
      status: "failed",
      failures,
      languages: {},
      exceptionsApplied: [],
    };
  }

  // Get base reference
  let base = baseRef || process.env.PX_COVERAGE_BASE;
  if (!base) {
    // Try origin/main, then main
    try {
      const originResult = spawnSync(
        "git",
        ["rev-parse", "--verify", "origin/main"],
        {
          cwd: root,
          encoding: "utf8",
          stdio: "pipe",
        },
      );
      if (originResult.status === 0) {
        base = "origin/main";
      } else {
        const mainResult = spawnSync("git", ["rev-parse", "--verify", "main"], {
          cwd: root,
          encoding: "utf8",
          stdio: "pipe",
        });
        if (mainResult.status === 0) {
          base = "main";
        } else {
          return {
            status: "failed",
            failures: [
              "No base reference found. Use --base <rev> or set PX_COVERAGE_BASE",
            ],
            languages: {},
            exceptionsApplied: [],
          };
        }
      }
    } catch {
      return {
        status: "failed",
        failures: [
          "No base reference found. Use --base <rev> or set PX_COVERAGE_BASE",
        ],
        languages: {},
        exceptionsApplied: [],
      };
    }
  }

  // Get merge base
  const mergeBase = getMergeBase(root, base);
  if (!mergeBase) {
    return {
      status: "failed",
      failures: [`Cannot resolve merge base with ${base}`],
      languages: {},
      exceptionsApplied: [],
    };
  }

  // Initialize coverage data variables
  let frontendCoverage = providedFrontend;
  let frontendSummary = providedSummary;
  let rustCoverage = providedRust;

  // Get changed lines from git diff (merge base to working tree)
  const diffText = getGitDiff(root, mergeBase);
  if (diffText === null) {
    return {
      status: "failed",
      failures: ["Failed to get git diff"],
      languages: {},
      exceptionsApplied: [],
    };
  }

  const changes = parseChangedLines(diffText);
  const changedLinesMap = expandChangedLines(changes);

  // Add untracked files
  const untrackedFiles = getUntrackedFiles(root);
  for (const filePath of untrackedFiles) {
    const lang = productionLanguage(filePath);
    if (lang) {
      const allLines = readFileAllLines(root, filePath);
      if (allLines.length > 0) {
        changedLinesMap.set(filePath, allLines);
      }
    }
  }

  // Evaluate each language
  const evaluateLanguages =
    language === "all" ? ["frontend", "rust"] : [language];

  for (const lang of evaluateLanguages) {
    const langFloors = coveragePolicy.floors?.[lang];
    if (!langFloors) continue;

    // Load coverage data if not provided
    if (lang === "frontend") {
      if (!frontendCoverage) frontendCoverage = loadFrontendCoverage(root);
      if (!frontendSummary) frontendSummary = loadFrontendSummary(root);

      if (!frontendCoverage) {
        failures.push(
          "Frontend coverage report missing. Run npm run coverage:frontend first.",
        );
        continue;
      }

      if (!frontendSummary) {
        failures.push(
          "Frontend coverage summary missing. Run npm run coverage:frontend first.",
        );
        continue;
      }
    } else if (lang === "rust") {
      if (!rustCoverage) rustCoverage = loadRustCoverage(root);

      if (!rustCoverage) {
        failures.push(
          "Rust coverage policy report missing. Run npm run coverage:rust first.",
        );
        continue;
      }
    }

    // Check changed lines for this language
    const langExceptions = exceptions.filter((e) => e.language === lang);
    let changedCovered = 0;
    let changedTotal = 0;
    const uncoveredLines = [];
    let zeroEligible = true;

    for (const [filePath, lines] of changedLinesMap.entries()) {
      const fileLang = productionLanguage(filePath);
      if (fileLang !== lang) continue;

      // Find exceptions for this file
      const fileExceptions = langExceptions.filter((e) => e.path === filePath);

      for (const line of lines) {
        // Check if line is coverable
        let coverable = false;
        let covered = false;

        if (lang === "frontend") {
          const fileLines = frontendCoverage.get(filePath);
          coverable = fileLines && fileLines.has(line);
          if (coverable) {
            const count = fileLines.get(line);
            covered = count > 0;
          }
        } else if (lang === "rust") {
          coverable =
            rustCoverage.files?.[filePath]?.lines?.[line] !== undefined;
          if (coverable) {
            covered = isRustLineCovered(rustCoverage, filePath, line);
          }
        }

        if (!coverable) continue;

        zeroEligible = false;

        // If covered, increment total and covered (never record as exception)
        if (covered) {
          changedCovered++;
          changedTotal++;
          continue;
        }

        // If not covered, check for active exception
        const matchingException = fileExceptions.find((e) =>
          e.lines.includes(line),
        );

        if (matchingException) {
          // Record exception and exclude from all counts
          exceptionsApplied.push({
            language: lang,
            path: filePath,
            line: line,
            reason: matchingException.reason,
          });
          continue; // Exclude entirely from changedTotal
        }

        // Not covered and no exception - add to uncovered
        changedTotal++;
        uncoveredLines.push({ path: filePath, line });
      }
    }

    // Check floors - use separate logic for each language
    let linesFloor;
    if (lang === "frontend") {
      linesFloor = checkFloor(
        frontendSummary.lines,
        frontendSummary.linesTotal,
        langFloors.lines?.minRatio,
      );
    } else if (lang === "rust") {
      const rustCovered = rustCoverage.totals?.covered;
      const rustTotal = rustCoverage.totals?.total;
      if (rustCovered === undefined || rustTotal === undefined) {
        failures.push(`${lang} expected totals missing or invalid`);
        continue;
      }
      linesFloor = checkFloor(
        rustCovered,
        rustTotal,
        langFloors.lines?.minRatio,
      );
    }

    const result = {
      lines: linesFloor,
      changed: {
        covered: changedCovered,
        total: changedTotal,
        percent: percent(changedCovered, changedTotal),
        pass: changedTotal === 0 || changedCovered * 10 >= changedTotal * 9,
        zeroEligible,
        uncoveredLines,
        exceptionsApplied: exceptionsApplied.filter((e) => e.language === lang),
      },
    };

    if (lang === "frontend") {
      const branchesFloor = checkFloor(
        frontendSummary.branches,
        frontendSummary.branchesTotal,
        langFloors.branches?.minRatio,
      );
      result.branches = branchesFloor;

      if (!branchesFloor.pass) {
        failures.push(
          `${lang} branches ${frontendSummary.branches}/${frontendSummary.branchesTotal} (${formatPercent(branchesFloor.percent)}%) below floor ${langFloors.branches.minRatio}`,
        );
      }
    }

    if (!linesFloor.pass) {
      failures.push(
        `${lang} lines ${linesFloor.covered}/${linesFloor.total} (${formatPercent(linesFloor.percent)}%) below floor ${langFloors.lines.minRatio}`,
      );
    }

    if (!result.changed.pass && !result.changed.zeroEligible) {
      const pct = formatPercent(result.changed.percent);
      failures.push(
        `${lang} changed lines ${result.changed.covered}/${result.changed.total} (${pct}%) below 90%`,
      );
    }

    languages[lang] = result;
  }

  const status = failures.length === 0 ? "passed" : "failed";

  return {
    status,
    generatedAt: new Date().toISOString(),
    base,
    mergeBase,
    failures,
    languages,
    exceptionsApplied,
  };
}

/**
 * Parse command line arguments.
 */
function parseArgs(argv) {
  const args = {
    language: "all",
    base: null,
  };

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === "--language" && argv[i + 1]) {
      args.language = argv[i + 1];
      i++;
    } else if (arg.startsWith("--language=")) {
      args.language = arg.split("=")[1];
    } else if (arg === "--base" && argv[i + 1]) {
      args.base = argv[i + 1];
      i++;
    } else if (arg.startsWith("--base=")) {
      args.base = arg.split("=")[1];
    }
  }

  return args;
}

/**
 * Main CLI entry point.
 */
function main() {
  const args = parseArgs(process.argv);
  const root = process.env.PX_COVERAGE_ROOT || moduleRoot;

  const report = evaluateCoverage(root, {
    language: args.language,
    baseRef: args.base,
  });

  // Write report
  const reportPath = resolve(root, ".local/coverage/policy-report.json");
  try {
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  } catch (error) {
    console.error(`Failed to write report: ${error.message}`);
    process.exit(1);
  }

  // Print human-readable output
  if (report.status === "passed") {
    console.log("coverage PASS");
  } else {
    console.log("coverage FAIL");
  }

  for (const [lang, result] of Object.entries(report.languages)) {
    if (result.changed.zeroEligible) {
      console.log(
        `${lang} changed lines: 0 coverable changed lines (no eligible changed lines; ratio not applied)`,
      );
    } else {
      const pct = formatPercent(result.changed.percent);
      console.log(
        `${lang} changed lines ${result.changed.covered}/${result.changed.total} (${pct}%)`,
      );
    }

    if (result.lines) {
      const pct = formatPercent(result.lines.percent);
      const status = result.lines.pass ? "PASS" : "FAIL";
      console.log(
        `${lang} lines ${result.lines.covered}/${result.lines.total} (${pct}%) floor ${result.lines.floor} ${status}`,
      );
    }

    if (result.branches) {
      const pct = formatPercent(result.branches.percent);
      const status = result.branches.pass ? "PASS" : "FAIL";
      console.log(
        `${lang} branches ${result.branches.covered}/${result.branches.total} (${pct}%) floor ${result.branches.floor} ${status}`,
      );
    }

    if (
      result.changed.uncoveredLines &&
      result.changed.uncoveredLines.length > 0
    ) {
      console.log(`Uncovered changed lines:`);
      for (const { path, line } of result.changed.uncoveredLines) {
        console.log(`  ${path}:${line}`);
      }
    }
  }

  if (report.failures && report.failures.length > 0) {
    console.error("\nFailures:");
    for (const failure of report.failures) {
      console.error(`  ${failure}`);
    }
  }

  process.exit(report.status === "passed" ? 0 : 1);
}

// Guard CLI execution
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
