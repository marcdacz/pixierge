import { defineConfig } from "@playwright/test";
import shared from "./playwright.shared";
if (
  process.env.PIXIERGE_RECORDING_APPROVED !== "1" &&
  !process.argv.includes("--list")
) {
  throw new Error(
    "Recording requires explicit owner approval. Use npm run demo:browser -- --recording-approved from the repository root after approval.",
  );
}
export default defineConfig(shared, {
  testMatch: ["**/demo.spec.ts", "**/*.demo.spec.ts"],
  outputDir: "test-results-demo",
  reporter: [["list"]],
  use: { trace: "off", screenshot: "off" },
});
