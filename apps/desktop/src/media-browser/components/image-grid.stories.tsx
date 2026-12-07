import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { ImageGrid } from "./image-grid";
import { Button } from "@pixierge/ui";
import { createLibrary } from "../fixtures";
const meta = {
  title: "Components/Image grid",
  component: ImageGrid,
  args: {
    items: createLibrary(72).items,
    size: 192,
    restoreId: null,
    onOpen: () => {},
  },
  decorators: [
    (Story) => (
      <div
        className="pixierge"
        style={{ display: "flex", flexDirection: "column", padding: 16 }}
      >
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof ImageGrid>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Browse: Story = {};
export const PhotosOnly: Story = { args: { photosOnly: true } };
export const Selection: Story = {
  args: { selecting: true, isSelected: (id) => id === "image-0" },
};
export const ThumbnailRecovery: Story = {
  render: (args) => {
    const [recovered, setRecovered] = useState(false);
    const item = createLibrary(1).items[0];
    return (
      <>
        <Button onClick={() => setRecovered(true)}>
          Replace thumbnail source
        </Button>
        <ImageGrid
          {...args}
          items={[
            {
              ...item,
              thumbnail: recovered ? item.thumbnail : "/photos/missing.jpg",
            },
          ]}
        />
      </>
    );
  },
};
