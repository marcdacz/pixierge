import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

export const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

export function environment(target, source = process.env) {
  const env = { ...source };
  if (target === "desktop" && process.platform === "darwin") {
    env.DEVELOPER_DIR ||= "/Applications/Xcode.app/Contents/Developer";
    if (!existsSync(env.DEVELOPER_DIR)) {
      throw new Error(
        "Install full Xcode or set DEVELOPER_DIR to its Developer directory.",
      );
    }
    const sdk = spawnSync("xcrun", ["--sdk", "macosx", "--show-sdk-path"], {
      env,
      encoding: "utf8",
    });
    if (sdk.status !== 0)
      throw new Error(
        "Xcode SDK unavailable; finish Xcode setup before retrying.",
      );
  }
  if (target === "browser") {
    const candidates = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? [env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH]
      : [
          chromium.executablePath(),
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        ];
    const executable = candidates.find(existsSync);
    if (!executable)
      throw new Error(
        "Browser missing. Run npx playwright install chromium, or set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH to an installed Chromium executable.",
      );
    env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = executable;
  }
  return env;
}

export function preflight(target) {
  if (!["tooling", "browser", "desktop"].includes(target))
    throw new Error("Target must be tooling, browser or desktop.");
  if (Number(process.versions.node.split(".")[0]) < 24)
    throw new Error("Node.js 24+ required.");
  const npm = spawnSync("npm", ["--version"], { encoding: "utf8" });
  if (npm.status !== 0 || Number(npm.stdout.trim().split(".")[0]) < 11)
    throw new Error("npm 11+ required.");
  if (!existsSync(resolve(root, "node_modules")))
    throw new Error("Dependencies missing. Run npm ci.");
  if (target === "desktop") {
    for (const command of ["cargo", "rustc"]) {
      if (spawnSync(command, ["--version"]).status !== 0)
        throw new Error(
          `${command} is unavailable. Install Rust before retrying.`,
        );
    }
  }
  return environment(target);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const target = process.argv[2] || "tooling";
    const env = preflight(target);
    console.log(`Preflight passed: ${target}`);
    if (target === "browser")
      console.log(`Browser: ${env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH}`);
    if (target === "desktop" && env.DEVELOPER_DIR)
      console.log(`Xcode: ${env.DEVELOPER_DIR}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
