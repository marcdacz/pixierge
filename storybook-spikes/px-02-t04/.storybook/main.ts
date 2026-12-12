import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StorybookConfig } from "@storybook/react-vite";

const repo =
  process.env.PIXIERGE_REPO ?? "/Users/marcdacz/src/worktrees/pixierge-px-02-t04";
const prototypeDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

export default {
  stories: ["../src/**/*.stories.tsx"],
  staticDirs: [
    path.join(repo, "apps/desktop/public"),
    path.join(repo, "apps/desktop/storybook-public"),
    // Prototype-only synthetic preview fixtures (no user photos).
    path.join(prototypeDir, "public"),
  ],
  addons: ["@storybook/addon-a11y"],
  framework: { name: "@storybook/react-vite", options: {} },
  core: { disableTelemetry: true },
  viteFinal: async (config) => ({
    ...config,
    resolve: {
      ...config.resolve,
      alias: [
        {
          find: "@baseline-ui-styles",
          replacement: path.join(repo, "packages/ui/src/styles.css"),
        },
        {
          find: "@baseline-media-styles",
          replacement: path.join(repo, "apps/desktop/src/media-browser/styles.css"),
        },
        {
          find: "@baseline-ui",
          replacement: path.join(repo, "packages/ui/src/index.ts"),
        },
        {
          find: "@baseline-theme",
          replacement: path.join(repo, "apps/desktop/src/use-theme.ts"),
        },
        {
          find: "@baseline",
          replacement: path.join(repo, "apps/desktop/src/media-browser"),
        },
      ],
      dedupe: ["react", "react-dom"],
    },
    server: {
      ...config.server,
      fs: { allow: [repo, prototypeDir] },
    },
  }),
} satisfies StorybookConfig;
