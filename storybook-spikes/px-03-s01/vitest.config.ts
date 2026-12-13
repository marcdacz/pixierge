import path from "node:path";
import { defineConfig } from "vitest/config";

const repo =
  process.env.PIXIERGE_REPO ?? "/Users/marcdacz/src/worktrees/pixierge-px-03-s01";

export default defineConfig({
  resolve: {
    alias: {
      "@baseline": path.join(repo, "apps/desktop/src/media-browser"),
    },
  },
  test: {
    include: ["src/**/*.test.{ts,tsx}"],
    environment: "node",
  },
});
