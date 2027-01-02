import { defineConfig } from "@playwright/test";
import shared from "./playwright.shared";

export default defineConfig(shared, {
  testMatch: ["**/performance/**/*.spec.ts"],
  use: { video: "off" },
});
