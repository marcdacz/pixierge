import type { Meta, StoryObj } from "@storybook/react-vite";
import { ScopeBrowser } from "./scope-browser";

const meta = {
  title: "Review/Folder search",
  id: "pixierge-folder-search",
  component: ScopeBrowser,
  parameters: { layout: "fullscreen" },
  args: {
    initialFolderId: "field",
    initialSearch: "Golden hour 01",
    latencyMs: 320,
    showResultFolders: true,
  },
} satisfies Meta<typeof ScopeBrowser>;
export default meta;
type Story = StoryObj<typeof meta>;

export const AcrossFolders: Story = {};
export const FolderWildcard: Story = {
  args: { initialSearch: 'folder:"Alp*/2026" Golden hour 01' },
};
export const Narrow: Story = {
  parameters: {
    viewport: {
      options: {
        phone: {
          name: "390 × 844",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
  },
  globals: { viewport: { value: "phone", isRotated: false } },
};

export const NarrowLongNames: Story = {
  ...Narrow,
  args: { initialSearch: "Ridge expedition" },
};

export const BackToSearch: Story = {
  ...Narrow,
  args: {
    initialFolderId: "alpine",
    initialSearch: 'folder:"Alpine/202*" Golden hour 01',
  },
};
