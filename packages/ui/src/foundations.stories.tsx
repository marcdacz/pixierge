import type { Meta, StoryObj } from "@storybook/react-vite";
import {
  FolderPlus,
  ChevronLeft,
  ChevronRight,
  Plus,
  Minus,
} from "lucide-react";
import { Button } from "./components/button";
export default {
  title: "Foundations/Pixierge",
  parameters: { layout: "fullscreen" },
} satisfies Meta;
export const TokensAndControls: StoryObj = {
  render: () => (
    <div className="foundation">
      <div className="brand">
        <img src="/logo.png" alt="Pixierge logo" />
        PIXIERGE
      </div>
      <h1>Quiet controls. Room for images.</h1>
      <section className="foundation-section">
        <h2>Existing Pixierge palette</h2>
        <div className="foundation-row">
          {["canvas", "surface", "surface-raised", "action", "focus"].map(
            (token) => (
              <div
                className="swatch"
                key={token}
                style={{ background: `var(--${token})` }}
              >
                {token}
              </div>
            ),
          )}
        </div>
      </section>
      <section className="foundation-section">
        <h2>Buttons and feedback</h2>
        <div className="foundation-row">
          <Button variant="primary">
            <FolderPlus size={18} />
            Add folder
          </Button>
          <Button>Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button disabled>Disabled</Button>
          <Button variant="primary" loading>
            Reading folder
          </Button>
        </div>
      </section>
      <section className="foundation-section">
        <h2>Viewer controls · Lucide</h2>
        <div className="foundation-row">
          {[ChevronLeft, ChevronRight, Plus, Minus].map((Icon, i) => (
            <Button
              key={i}
              size="icon"
              aria-label={["Previous", "Next", "Zoom in", "Zoom out"][i]}
            >
              <Icon size={20} />
            </Button>
          ))}
        </div>
      </section>
    </div>
  ),
};
