import type { Meta, StoryObj } from "@storybook/react-vite";
import { ScopeBrowser } from "./scope-browser";

const meta = {
  title: "Spike/PX-03-S01 scope",
  component: ScopeBrowser,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Private prototype for review, not production code. Suggested defaults: the grid shows images directly in the selected folder; filename search covers the selected folder and its subfolders; Select all includes matching images that are not loaded. Suggested scope is not approved.",
      },
    },
  },
  args: {
    initialFolderId: "field",
    initialTheme: "dark",
    latencyMs: 320,
    pageSize: 24,
  },
} satisfies Meta<typeof ScopeBrowser>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const LongFolderName: Story = {
  args: { initialFolderId: "alpine" },
};

export const EightLevelFolder: Story = {
  args: { initialFolderId: "alpine-originals" },
};

export const LongCurrentBreadcrumb: Story = {
  args: { initialFolderId: "alpine-long" },
};

export const ShortScreenManyChildren: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine", pageSize: 3 },
};

export const SearchSubtree: Story = {
  args: { initialFolderId: "alpine", initialSearch: "golden" },
};

export const SearchRoot: Story = {
  args: { initialFolderId: "field", initialSearch: "golden" },
};

export const SearchNoResults: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine", initialSearch: "not-a-matching-filename" },
};

export const SelectAllUnloaded: Story = {
  args: { initialFolderId: "field", initialSearch: "golden", autoSelectAll: true },
};

export const SelectionZeroActions: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine-day1", initialSelectionMode: true },
};

export const LoadingFolder: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine-originals", latencyMs: 5000 },
};

export const EmptyFolder: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "archive" },
};

export const EmptyFolderWithSubfolders: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine-december" },
};

export const FirstLoadError: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine-originals", failFirstLoad: true },
};

export const SearchFirstLoadError: Story = {
  tags: ["!dev"],
  args: {
    initialFolderId: "alpine",
    initialSearch: "golden",
    failFirstLoad: true,
  },
};

export const PageLoadError: Story = {
  args: {
    initialFolderId: "field",
    initialSearch: "golden",
    failFirstPage: true,
  },
};

export const LightTheme: Story = {
  args: { initialTheme: "light", initialFolderId: "alpine-day1" },
};

const phone = {
  viewport: {
    options: {
      phone: {
        name: "Mobile · 390 × 844",
        styles: { width: "390px", height: "844px" },
        type: "mobile",
      },
    },
  },
  globals: { viewport: { value: "phone", isRotated: false } },
};

export const MobileBrowse: Story = {
  args: { initialFolderId: "alpine-day1" },
  parameters: phone.viewport,
  globals: phone.globals,
};

export const MobileSearch: Story = {
  tags: ["!dev"],
  args: { initialFolderId: "alpine", initialSearch: "golden" },
  parameters: phone.viewport,
  globals: phone.globals,
};

export const MobileSelection: Story = {
  args: {
    initialFolderId: "field",
    initialSearch: "golden",
    autoSelectAll: true,
  },
  parameters: phone.viewport,
  globals: phone.globals,
};
