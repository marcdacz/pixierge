import type { Preview } from "@storybook/react-vite";
import "@baseline-media-styles";
import "../src/spike.css";

export default {
  parameters: {
    layout: "fullscreen",
    backgrounds: { disable: true },
    a11y: { test: "error" },
    docs: {
      description: {
        component:
          "Private PX-02-T04 prototype. Fixture-only catalog adapter: no Tauri IPC, SQLite, filesystem writes or production integration. State copy is under review.",
      },
    },
  },
} satisfies Preview;
