import { defineConfig } from "vitest/config";
import desktopConfig from "./apps/desktop/vitest.config.ts";

export default defineConfig({
  test: {
    ...desktopConfig.test,
    include: [
      "apps/desktop/src/**/*.test.{ts,tsx}",
      "packages/ui/src/**/*.test.{ts,tsx}",
    ],
    setupFiles: ["./apps/desktop/src/media-browser/test-setup.ts"],
    coverage: {
      provider: "v8",
      include: [
        "apps/desktop/src/**/*.{ts,tsx}",
        "packages/ui/src/**/*.{ts,tsx}",
      ],
      exclude: [
        "**/*.d.ts",
        "**/*.stories.*",
        "**/*.test.*",
        "**/test-setup.ts",
        "**/fixtures.ts",
      ],
      reportsDirectory: ".local/coverage/frontend",
      reporter: ["text", "html", "json", "json-summary"],
    },
  },
});
