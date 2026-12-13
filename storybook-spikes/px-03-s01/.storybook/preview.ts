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
          "Private PX-03-S01 prototype. Mock catalog only: no Tauri IPC, SQLite, filesystem writes, viewer or production integration. Suggested scope defaults are not approved.",
      },
    },
  },
} satisfies Preview;
