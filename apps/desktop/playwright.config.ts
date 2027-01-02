import { defineConfig } from "@playwright/test";
import shared from "./playwright.shared";
export default defineConfig(shared, {
  testIgnore: ["**/demo.spec.ts", "**/*.demo.spec.ts", "**/performance/**"],
  use: { video: "off" },
});
