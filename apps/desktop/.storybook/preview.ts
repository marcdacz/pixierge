import type { Preview } from "@storybook/react-vite";
import "../src/media-browser/styles.css";
export default {
  parameters: {
    layout: "fullscreen",
    backgrounds: { disable: true },
    a11y: { test: "error" },
  },
} satisfies Preview;
