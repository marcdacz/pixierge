import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { ImageViewer } from "./image-viewer";
import { createLibrary } from "../fixtures";
const meta = {
  title: "Components/Image viewer",
  component: ImageViewer,
  args: {
    items: createLibrary(3).items,
    index: 0,
    onNavigate: () => {},
    onClose: () => {},
  },
  decorators: [
    (Story) => (
      <div className="pixierge">
        <Story />
      </div>
    ),
  ],
  render: (args) => {
    const [index, setIndex] = useState(args.index);
    const [open, setOpen] = useState(true);
    return open ? (
      <ImageViewer
        {...args}
        index={index}
        onNavigate={setIndex}
        onClose={() => setOpen(false)}
      />
    ) : (
      <p role="status">Viewer closed</p>
    );
  },
} satisfies Meta<typeof ImageViewer>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Browse: Story = {};
export const SingleImage: Story = { args: { items: createLibrary(1).items } };
export const Unavailable: Story = {
  args: {
    items: [{ ...createLibrary(1).items[0], full: "/photos/missing.jpg" }],
  },
};
