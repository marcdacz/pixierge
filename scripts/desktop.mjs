import { spawn } from "node:child_process";
import { preflight, root } from "./preflight.mjs";

try {
  const [mode, ...args] = process.argv.slice(2);
  if (!["dev", "build"].includes(mode))
    throw new Error("Usage: desktop.mjs dev|build [Tauri arguments]");
  const child = spawn(
    "npm",
    ["run", "tauri", "--workspace", "@pixierge/desktop", "--", mode, ...args],
    {
      cwd: root,
      env: preflight("desktop"),
      stdio: "inherit",
    },
  );
  child.on("error", (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code) => {
    process.exitCode = code ?? 1;
  });
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => child.kill(signal));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
