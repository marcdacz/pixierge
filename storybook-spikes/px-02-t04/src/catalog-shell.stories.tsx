import type { Meta, StoryObj } from "@storybook/react-vite";
import { CatalogShell } from "./catalog-shell";

const meta = {
  title: "Spike/PX-02-T04 add and reopen",
  component: CatalogShell,
  parameters: {
    layout: "fullscreen",
    docs: {
      description: {
        component:
          "Private PX-02-T04 prototype aligned to the reviewed PX-03 error patterns. Startup restores the last viewed registered library, otherwise the first, otherwise Add folder. Errors are concise inline rows with one action and the valid grid retained; retries are explicit only; a failed retry keeps the committed grid. An interrupted import reads \"Import was interrupted.\" with no total; scan progress counters come from live scan events only. Mock catalog only: no IPC, SQLite or filesystem writes.",
      },
    },
  },
  args: {
    scenario: "twoLibraries",
    latencyMs: 320,
    retryingMs: 900,
    theme: "dark",
  },
  argTypes: {
    scenario: { control: false },
    latencyMs: { control: false },
    retryingMs: { control: false },
    lastViewedSourceId: { control: false },
    autoOpen: { control: false },
    failFirstRetry: { control: false },
  },
} satisfies Meta<typeof CatalogShell>;

export default meta;
type Story = StoryObj<typeof meta>;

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

/** Startup probe in flight. No library content is guessed while it runs. */
export const Reopening: Story = { args: { latencyMs: 60000 } };

/** The last viewed library (Books) is restored, not the first registered one. */
export const ReopenLastViewed: Story = {
  args: { lastViewedSourceId: "src-books" },
};

/** With no usable last viewed library, the first registered library opens. */
export const ReopenFirstRegistered: Story = {};

/** No registered libraries: Add folder is the only path forward. */
export const AddFirstFolder: Story = { args: { scenario: "empty" } };

/** Permission revoked. Last known items and counts stay visible. */
export const SourceNeedsPermission: Story = {
  args: { scenario: "permissionDenied", lastViewedSourceId: "src-pictures" },
};

/** Folder moved or deleted. Same retained metadata, different copy and action. */
export const SourceMissing: Story = {
  args: { scenario: "missing", lastViewedSourceId: "src-pictures" },
};

/** Interrupted import: committed counters, explicit Retry, no estimated total. */
export const InterruptedScan: Story = { args: { scenario: "interrupted" } };

/** First explicit retry fails inline; the next one succeeds. Grid is retained. */
export const RetryFailsThenSucceeds: Story = {
  args: { scenario: "interrupted", failFirstRetry: true },
};

/** Import in progress: counters only, no estimate or percentage. */
export const ScanInProgress: Story = { args: { scenario: "runningScan" } };

/** Damaged catalog: one explicit recovery action. */
export const StoreRecoveryRequired: Story = { args: { scenario: "recovery" } };

/** Add folder rejected because an existing library already covers the folder. */
export const AddFolderOverlaps: Story = { args: { autoOpen: "overlap" } };

/** Selection mode in persistent mode: file actions disabled with a reason. */
export const PersistentActionsUnavailable: Story = {
  args: { initialSelection: true },
};

export const LightTheme: Story = {
  args: { lastViewedSourceId: "src-books", theme: "light" },
};

export const NarrowNeedsPermission: Story = {
  args: { scenario: "permissionDenied", lastViewedSourceId: "src-pictures" },
  parameters: phone.viewport,
  globals: phone.globals,
};

export const NarrowInterruptedScan: Story = {
  args: { scenario: "interrupted" },
  parameters: phone.viewport,
  globals: phone.globals,
};
