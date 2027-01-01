import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { environment, root } from "./preflight.mjs";

const INSTALL_COMMAND =
  "rustup toolchain install 1.97.1 --profile minimal --component clippy";

export function toolFailureMessage(result) {
  if (result.error) {
    if (result.error.code === "ENOENT") {
      return `Required command 'rustup' not found in PATH.\n\nInstall fix: ${INSTALL_COMMAND}`;
    }
    return result.error.message;
  }

  if (result.status !== 0) {
    const output = (result.stderr ?? "") + (result.stdout ?? "");
    if (
      /not installed|no such command|component.*clippy|toolchain.*is not installed/i.test(
        output,
      )
    ) {
      return `The Rust toolchain or clippy component is missing.\n\nInstall fix: ${INSTALL_COMMAND}`;
    }
  }

  return null;
}

function main() {
  const baseline = JSON.parse(
    readFileSync(new URL("./clippy-baseline.json", import.meta.url), "utf8"),
  );
  const result = spawnSync(
    "rustup",
    [
      "run",
      "1.97.1",
      "cargo",
      "clippy",
      "--workspace",
      "--all-targets",
      "--locked",
      "--message-format=json",
    ],
    {
      cwd: root,
      env: environment("desktop"),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  process.stderr.write(result.stderr ?? "");

  const failureMessage = toolFailureMessage(result);
  if (failureMessage) {
    process.stderr.write(failureMessage + "\n");
    process.exitCode = 1;
    return;
  }

  const diagnosticLocations = new Set();
  const counts = new Map();
  let newWarnings = 0;
  for (const line of result.stdout.trim().split("\n").filter(Boolean)) {
    const { reason, message } = JSON.parse(line);
    if (reason !== "compiler-message") continue;
    if (message.level === "error") {
      process.stderr.write(message.rendered);
      continue;
    }
    if (message.level !== "warning") continue;

    const span = message.spans.find(({ is_primary }) => is_primary);
    const code = message.code?.code;
    if (code && span) {
      const location = JSON.stringify([
        code,
        span.file_name,
        span.byte_start,
        span.byte_end,
      ]);
      if (diagnosticLocations.has(location)) continue;
      diagnosticLocations.add(location);

      // Persist the exact diagnostic source text rather than its mutable line number.
      const key = JSON.stringify([
        code,
        span.file_name,
        span.text.map(({ text }) => text.trim()).join("\n"),
      ]);
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count <= (baseline[key] ?? 0)) continue;
    }
    newWarnings++;
    process.stderr.write(message.rendered ?? message.message + "\n");
  }

  const stale = Object.keys(baseline).filter(
    (key) => (counts.get(key) ?? 0) < baseline[key],
  );
  for (const key of stale)
    console.error(`Remove or reduce resolved Clippy baseline entry: ${key}`);
  if (newWarnings)
    console.error(`Clippy found ${newWarnings} unbaselined warning(s).`);
  if (result.status !== 0 || newWarnings || stale.length) process.exitCode = 1;
  else
    console.log(
      `Clippy passed with ${diagnosticLocations.size} documented existing diagnostics.`,
    );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
