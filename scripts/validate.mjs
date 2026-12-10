import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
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
  "rust-format": ["npm", ["run", "format:rust:check"]],
};

export function selection(args) {
  if (args.length === 1 && args[0] === "--full")
    return { names: Object.keys(checks), extra: [] };
  const [name, ...extra] = args;
  if (!Object.hasOwn(checks, name) || (extra.length && name !== "browser"))
    throw new Error(
      "Use --full, or scripts|unit|types|format|build|storybook|browser|rust|rust-format. Browser accepts Playwright arguments; build app and Storybook first.",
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

async function main() {
  const { names, extra } = selection(process.argv.slice(2));
  // Preflight all selected dependencies before doing expensive builds.
  let env = preflight(names.includes("browser") ? "browser" : "tooling");
  if (names.includes("rust") || names.includes("rust-format"))
    env = { ...env, ...preflight("desktop") };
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
    browser: env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || null,
    developerDir: env.DEVELOPER_DIR || null,
    revision: snapshot(),
    mode: names.length > 1 ? "full" : "focused",
    checks: [],
    status: "running",
  };
  const reportPath = resolve(directory, "report.json");
  const save = () =>
    writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", {
      mode: 0o600,
    });
  save();
  for (const name of names) {
    const [command, args] = checks[name];
    const actualArgs = [...args, ...(name === "browser" ? extra : [])];
    console.log(`Running ${name}…`);
    const result = await runLogged(command, actualArgs, {
      env,
      log: resolve(directory, `${name}.log`),
    });
    report.checks.push({ name, command: [command, ...actualArgs], ...result });
    save();
    console.log(
      `${result.exitCode === 0 && !result.timedOut ? "PASS" : "FAIL"} ${name} (${(result.durationMs / 1000).toFixed(1)}s)`,
    );
    if (result.exitCode !== 0 || result.timedOut) break;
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
  console.log(`Report: ${relative(root, reportPath)}`);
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
