import type { StorybookConfig } from "@storybook/react-vite";
export default {
  stories: [
    "../src/**/*.stories.tsx",
    "../../../packages/ui/src/**/*.stories.tsx",
  ],
  staticDirs: ["../public", "../storybook-public"],
  addons: ["@storybook/addon-a11y"],
  framework: { name: "@storybook/react-vite", options: {} },
  core: { disableTelemetry: true },
  viteFinal: async (config) => ({
    ...config,
    server: { ...config.server, fs: { allow: ["../.."] } },
  }),
} satisfies StorybookConfig;
