import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { HeaderSearch, NotificationBell, ThemeToggle } from "./header-controls";
const meta = {
  title: "Components/Search",
  component: HeaderSearch,
  args: { value: "", disabled: false, busy: false, onChange: () => {} },
  decorators: [
    (Story) => (
      <div className="pixierge" style={{ padding: 24 }}>
        <Story />
      </div>
    ),
  ],
  render: (args) => {
    const [value, setValue] = useState(args.value);
    return <HeaderSearch {...args} value={value} onChange={setValue} />;
  },
} satisfies Meta<typeof HeaderSearch>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Search: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.type(canvas.getByRole("searchbox"), "Alpine");
    await userEvent.click(canvas.getByRole("button", { name: "Clear search" }));
    await expect(canvas.getByRole("searchbox")).toHaveValue("");
    await expect(canvas.getByRole("searchbox")).toHaveFocus();
  },
};
export const Pending: Story = { args: { value: "Alpine", busy: true } };
export const Disabled: Story = { args: { value: "Alpine", disabled: true } };
export const Notifications: Story = { render: () => <NotificationBell /> };
export const Theme: Story = {
  render: () => {
    const [theme, setTheme] = useState<"dark" | "light">("dark");
    return (
      <div
        data-theme={theme}
        className="header-actions"
        style={{ background: "var(--canvas)", padding: 16 }}
      >
        <ThemeToggle
          theme={theme}
          onToggle={() => setTheme(theme === "dark" ? "light" : "dark")}
        />
        <NotificationBell />
      </div>
    );
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await userEvent.click(
      canvas.getByRole("button", { name: "Switch to light theme" }),
    );
    await expect(
      canvas.getByRole("button", { name: "Switch to dark theme" }),
    ).toHaveAttribute("aria-pressed", "true");
  },
};
