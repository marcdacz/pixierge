import { spawnSync } from "node:child_process";
import { preflight, root } from "./preflight.mjs";

// Reject before browser preflight, builds, permissions or capture preparation.
const args = process.argv.slice(2);
if (args.length !== 1 || args[0] !== "--recording-approved") {
  console.error(
    "Recording not authorised. Ask the owner first; after an explicit yes, run npm run demo:browser -- --recording-approved.",
  );
  process.exitCode = 1;
} else {
  try {
    const env = { ...preflight("browser"), PIXIERGE_RECORDING_APPROVED: "1" };
    for (const argv of [
      ["run", "build"],
      ["run", "build-storybook"],
      ["run", "demo:browser", "--workspace", "@pixierge/desktop"],
    ]) {
      const result = spawnSync("npm", argv, {
        cwd: root,
        env,
        stdio: "inherit",
      });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        process.exitCode = result.status ?? 1;
        break;
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
