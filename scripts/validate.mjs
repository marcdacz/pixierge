import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readSync,
  writeFileSync,
  lstatSync,
  readlinkSync,
} from "node:fs";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { preflight, root } from "./preflight.mjs";

export const checks = {
  scripts: ["node", ["--test", "scripts/tooling.test.mjs"]],
  unit: ["npm", ["test"]],
  types: ["npm", ["run", "typecheck"]],
  format: ["npm", ["run", "format:check"]],
  build: ["npm", ["run", "build"]],
  storybook: ["npm", ["run", "build-storybook"]],
  browser: [
    "npm",
    ["run", "test:browser", "--workspace", "@pixierge/desktop", "--"],
  ],
  rust: ["npm", ["run", "check:rust"]],
  "rust-test": ["cargo", ["test", "--workspace", "--locked"]],
  "rust-format": ["npm", ["run", "format:rust:check"]],
  "lint-frontend": ["npm", ["run", "lint:frontend"]],
  "lint-rust": ["npm", ["run", "lint:rust"]],
  coverage: ["npm", ["run", "coverage"]],
  "search-performance": [
    "cargo",
    [
      "test",
      "-p",
      "pixierge-core",
      "--release",
      "--locked",
      "--lib",
      "catalog::search_perf::benchmark_search_50k_item_catalog_warm_paged_queries",
      "--",
      "--ignored",
      "--exact",
      "--nocapture",
    ],
  ],
  "thumbnail-performance": [
    "npm",
    [
      "run",
      "test:browser",
      "--workspace",
      "@pixierge/desktop",
      "--",
      "--config",
      "playwright.performance.config.ts",
    ],
  ],
  desktop: ["npm", ["run", "test:desktop"]],
};

export function selection(args, platform = process.platform) {
  if (args.length === 1 && args[0] === "--full")
    return {
      names: Object.keys(checks).filter(
        (name) => name !== "desktop" || platform === "darwin",
      ),
      extra: [],
    };
  if (args.length === 1 && args[0] === "performance")
    return {
      names: [
        "search-performance",
        "storybook",
        "build",
        "thumbnail-performance",
      ],
      extra: [],
    };
  const [name, ...extra] = args;
  if (name === "thumbnail-performance" && extra.length === 0)
    return { names: ["storybook", "build", name], extra: [] };
  if (name === "desktop" && platform !== "darwin")
    throw new Error("Desktop smoke validation requires macOS.");
  if (!Object.hasOwn(checks, name) || (extra.length && name !== "browser"))
    throw new Error(
      "Use --full, or scripts|unit|types|format|build|storybook|browser|rust|rust-test|rust-format|lint-frontend|lint-rust|coverage|performance|search-performance|thumbnail-performance|desktop. Browser accepts Playwright arguments; build app and Storybook first.",
    );
  if (
    extra.some(
      (arg) =>
        /^(?:-c|--config)(?:=|$)/.test(arg) ||
        arg === "-c" ||
        arg.startsWith("-c="),
    )
  )
    throw new Error(
      "Browser validation cannot override its configuration; use the separate approved demo command for recording.",
    );
  return { names: [name], extra };
}

export function snapshot(cwd = root) {
  const git = (...args) => execFileSync("git", args, { cwd });
  const hash = createHash("sha256");
  const head = git("rev-parse", "HEAD").toString().trim();
  hash.update(head);
  const paths = [
    ...new Set(
      git("ls-files", "-z", "--cached", "--others", "--exclude-standard")
        .toString()
        .split("\0")
        .filter(Boolean),
    ),
  ].sort();
  for (const path of paths) {
    hash.update(JSON.stringify(path));
    const full = resolve(cwd, path);
    try {
      const stat = lstatSync(full);
      hash.update(String(stat.mode));
      if (stat.isSymbolicLink()) hash.update(`link:${readlinkSync(full)}`);
      else if (stat.isFile())
        hash.update(createHash("sha256").update(readFileSync(full)).digest());
      else throw new Error(`Unsupported evidence input: ${path}`);
    } catch (error) {
      if (error.code === "ENOENT") hash.update("deleted");
      else throw error;
    }
  }
  return { head, fingerprint: hash.digest("hex") };
}

export function runLogged(
  command,
  args,
  { cwd = root, env = process.env, log, timeoutMs = 600000 },
) {
  return new Promise((resolveResult) => {
    const fd = openSync(log, "w", 0o600);
    const started = Date.now();
    let timedOut = false;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", fd, fd],
      detached: process.platform !== "win32",
    });
    const terminate = (signal) => {
      try {
        if (process.platform === "win32") child.kill(signal);
        else process.kill(-child.pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    };
    let force;
    const timer = setTimeout(() => {
      timedOut = true;
      terminate("SIGTERM");
      force = setTimeout(() => terminate("SIGKILL"), 2000);
    }, timeoutMs);
    child.on("error", (error) =>
      writeFileSync(log, `${error.message}\n`, { flag: "a" }),
    );
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      clearTimeout(force);
      closeSync(fd);
      resolveResult({
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - started,
        log: relative(root, log),
      });
    });
  });
}

function failureDetail(result) {
  if (result.timedOut) return "timed out";
  if (result.signal) return `terminated by ${result.signal}`;
  const fd = openSync(resolve(root, result.log), "r");
  const buffer = Buffer.alloc(32 * 1024);
  try {
    const size = readSync(fd, buffer);
    const diagnostic = buffer
      .toString("utf8", 0, size)
      .replace(/\x1b\[[0-9;]*m/g, "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) =>
        /^(?:error\b|fatal\b|fail\b|not ok\b|npm error\b)|\berror TS\d+:|\bspawn .+ (?:ENOENT|EACCES)\b/i.test(
          line,
        ),
      );
    return diagnostic?.slice(0, 240) ?? `exit ${result.exitCode}; see log`;
  } finally {
    closeSync(fd);
  }
}

export function hasPerformanceMeasurement(name, report) {
  if (report?.check !== name) return false;
  if (name === "search-performance") {
    return (
      report.items === 50_000 &&
      report.iterations === 100 &&
      Array.isArray(report.measurements) &&
      ["first", "next"].every((page) =>
        report.measurements.some(
          (row) =>
            row?.page === page &&
            Number.isFinite(row.p95Ms) &&
            Number.isFinite(row.budgetMs),
        ),
      )
    );
  }
  return (
    name === "thumbnail-performance" &&
    report.fixture?.unique === 120 &&
    [report.peakDecodes, report.peakThumbnailURLs, report.maxMounted].every(
      Number.isFinite,
    ) &&
    Array.isArray(report.thumbnailWidths) &&
    report.thumbnailWidths.length > 0 &&
    report.thumbnailWidths.every(Number.isFinite)
  );
}

async function main() {
  const { names, extra } = selection(process.argv.slice(2));
  const directory = resolve(
    root,
    ".local/validation",
    new Date().toISOString().replaceAll(":", "-") + `-${process.pid}`,
  );
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const report = {
    startedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    browser: null,
    developerDir: null,
    revision: snapshot(),
    mode: process.argv[2] === "--full" ? "full" : "focused",
    checks: [],
    status: "running",
  };
  const reportPath = resolve(directory, "report.json");
  const save = () =>
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", {
      mode: 0o600,
    });
  save();
  let env;
  try {
    // Preflight all selected dependencies before doing expensive builds.
    env = preflight(
      names.some(
        (name) => name === "browser" || name === "thumbnail-performance",
      )
        ? "browser"
        : "tooling",
    );
    if (
      names.includes("rust") ||
      names.includes("rust-test") ||
      names.includes("rust-format") ||
      names.includes("lint-rust") ||
      names.includes("search-performance") ||
      names.includes("coverage") ||
      names.includes("desktop")
    )
      env = { ...env, ...preflight("desktop") };
    report.browser = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || null;
    report.developerDir = env.DEVELOPER_DIR || null;
  } catch (error) {
    report.status = "failed";
    report.reason = error.message;
    report.finishedAt = new Date().toISOString();
    save();
    console.error(
      `FAIL preflight: ${error.message} (${relative(root, reportPath)})`,
    );
    process.exitCode = 1;
    return;
  }
  for (const name of names) {
    const [command, args] = checks[name];
    const browserArgs = extra;
    const actualArgs = [...args, ...(name === "browser" ? browserArgs : [])];
    const measurementPath = name.endsWith("-performance")
      ? resolve(directory, `${name}.json`)
      : null;
    const result = await runLogged(command, actualArgs, {
      env: measurementPath
        ? {
            ...env,
            PX_PERFORMANCE_REPORT: measurementPath,
            PIXIERGE_PERF_ITERATIONS: "100",
          }
        : env,
      log: resolve(directory, `${name}.log`),
    });
    if (measurementPath && result.exitCode === 0) {
      try {
        const measurement = JSON.parse(readFileSync(measurementPath, "utf8"));
        if (!hasPerformanceMeasurement(name, measurement))
          throw new Error("Unexpected measurement");
      } catch (error) {
        result.exitCode = 1;
        console.error(
          `Missing or invalid ${name} measurement: ${error.message}`,
        );
      }
    }
    report.checks.push({
      name,
      command: [command, ...actualArgs],
      ...result,
      ...(measurementPath
        ? { measurement: relative(root, measurementPath) }
        : {}),
    });
    save();
    if (result.exitCode !== 0 || result.timedOut) {
      console.error(`FAIL ${name}: ${failureDetail(result)} (${result.log})`);
      break;
    }
  }
  report.finishedAt = new Date().toISOString();
  report.finalRevision = snapshot();
  report.status =
    report.checks.length === names.length &&
    report.checks.every((c) => c.exitCode === 0 && !c.timedOut) &&
    report.revision.fingerprint === report.finalRevision.fingerprint
      ? "passed"
      : "failed";
  if (report.revision.fingerprint !== report.finalRevision.fingerprint)
    report.reason =
      "Source changed during validation; evidence is not current.";
  save();
  if (report.reason) console.error(report.reason);
  const passed = report.checks.filter((c) => c.exitCode === 0 && !c.timedOut);
  console.log(
    `${report.status.toUpperCase()} ${report.mode}: ${passed.length}/${names.length} checks passed | fingerprint ${report.revision.fingerprint} | report ${relative(root, reportPath)}`,
  );
  if (report.status !== "passed") process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
