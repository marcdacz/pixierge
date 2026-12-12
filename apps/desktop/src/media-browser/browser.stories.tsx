import type { Meta, StoryObj } from "@storybook/react-vite";
import { MediaBrowser } from "./browser-preview";
import { deniedAdapter } from "./fixtures";
const meta = {
  title: "Flows/Media browser",
  id: "milestone-1-media-browser",
  argTypes: { adapter: { control: false } },
  component: MediaBrowser,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Private session prototype. Changing fixture controls resets the session; theme and broken-image controls update in place. Actions affect session records only.",
      },
    },
  },
  args: { initialState: "ready", count: 72, theme: "dark" },
} satisfies Meta<typeof MediaBrowser>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Browse: Story = {};
export const LongFolderName: Story = { args: { longFolderName: true } };
export const ManyChildFolders: Story = { args: { manyChildFolders: true } };
export const FirstFolder: Story = { args: { initialState: "empty" } };
export const ReadingFolder: Story = { args: { initialState: "loading" } };
export const UnavailableFolder: Story = {
  args: { initialState: "error", adapter: deniedAdapter },
};
export const BrokenImage: Story = { args: { brokenImage: true } };
export const TenThousandImages: Story = { args: { count: 10000 } };
export const SingleImage: Story = { args: { count: 1 } };
export const LightTheme: Story = { args: { theme: "light" } };

export const Selection: Story = { args: { selectionPreview: true } };
export const SelectionRecovery: Story = {
  args: { selectionPreview: true, failFirstAction: true },
};
export const SelectionTenThousand: Story = {
  args: { selectionPreview: true, count: 10000 },
};
export const MobileSelection: Story = {
  args: { selectionPreview: true },
  parameters: {
    viewport: {
      options: {
        phone: {
          name: "Mobile · 390 × 844",
          styles: { width: "390px", height: "844px" },
          type: "mobile",
        },
      },
    },
  },
  globals: { viewport: { value: "phone", isRotated: false } },
};

export const PhotosOnly: Story = {
  args: { initialPhotosOnly: true, initialSidebarCollapsed: true },
};
export const PhotosOnlySelection: Story = {
  args: {
    initialPhotosOnly: true,
    initialSidebarCollapsed: true,
    selectionPreview: true,
  },
};

export const SearchMatches: Story = { args: { initialSearch: "Alpine" } };
export const SearchNoResults: Story = {
  args: { initialSearch: "not-a-matching-filename" },
};
export const NestedFolders: Story = {};

export const EightLevelFolders: Story = { args: { folderDepth: 8 } };
export const MobileEightLevelFolders: Story = {
  ...MobileSelection,
  args: { folderDepth: 8, selectionPreview: false },
};
