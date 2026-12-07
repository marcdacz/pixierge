import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { FolderTree } from "./folder-tree";
import { createLibrary } from "../fixtures";
const meta = {
  title: "Components/Folder tree",
  component: FolderTree,
  args: {
    folders: createLibrary(72, 8).folders,
    selected: "field",
    onSelect: () => {},
  },
  decorators: [
    (Story) => (
      <div className="pixierge" style={{ padding: 16, maxWidth: 320 }}>
        <Story />
      </div>
    ),
  ],
  render: (args) => {
    const [selected, setSelected] = useState(args.selected);
    return <FolderTree {...args} selected={selected} onSelect={setSelected} />;
  },
} satisfies Meta<typeof FolderTree>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Browse: Story = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const name of [
      "Alpine",
      "2026",
      "December",
      "Camp",
      "North ridge",
      "Day 1",
    ]) {
      await userEvent.click(
        canvas.getByRole("button", { name: `Expand ${name}` }),
      );
    }
    await userEvent.click(canvas.getByRole("button", { name: "Originals 6" }));
    await expect(
      canvas.getByRole("button", { name: "Originals 6" }),
    ).toHaveAttribute("aria-current", "page");
  },
};
export const Busy: Story = { args: { busy: true } };
export const Empty: Story = { args: { folders: [] } };
export const LargeHierarchy: Story = {
  args: {
    folders: [
      { id: "field", name: "Media", path: "Media", count: 0 },
      ...Array.from({ length: 200 }, (_, i) => ({
        id: `collection-${i}`,
        parentId: "field",
        name: `Collection ${i + 1}`,
        path: `Media / Collection ${i + 1}`,
        count: 0,
      })),
      ...Array.from({ length: 9800 }, (_, i) => ({
        id: `leaf-${i}`,
        parentId: `collection-${i % 200}`,
        name: `Folder ${i + 1}`,
        path: `Media / Folder ${i + 1}`,
        count: 0,
      })),
    ],
  },
};
