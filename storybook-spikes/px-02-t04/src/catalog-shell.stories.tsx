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
          "Private PX-02-T04 prototype aligned to the reviewed PX-03 error patterns. Startup restores the last viewed registered library, otherwise the first, otherwise Add folder. Errors are concise inline rows with one action and the valid grid retained; retries are explicit only. Import progress is scoped to its job: Cancel import addresses that job, disables while stopping, and leaves committed rows in place; a cancelled import reports committed counts only. Previews show a real rendered tile or a short metadata label (No preview, Preview too large, Preview unavailable). Mock catalog only: no IPC, SQLite or filesystem writes.",
      },
    },
  },
  args: {
    scenario: "twoLibraries",
    latencyMs: 320,
    retryingMs: 900,
    scanTickMs: 1200,
    cancelLatencyMs: 900,
    theme: "dark",
  },
  argTypes: {
    scenario: { control: false },
    latencyMs: { control: false },
    retryingMs: { control: false },
    scanTickMs: { control: false },
    cancelLatencyMs: { control: false },
    lastViewedSourceId: { control: false },
    autoOpen: { control: false },
    autoCancelMs: { control: false },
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

/** Fast, observable scan ticks for the interactive cancel stories. */
const liveScan = { scanTickMs: 400, latencyMs: 120 };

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

/**
 * Import in progress with the Cancel import control. Counters come from the
 * live scan frame; pressing Cancel stops the job and keeps committed rows.
 */
export const ScanInProgress: Story = {
  args: { scenario: "runningScan", ...liveScan },
};

/**
 * Stop in flight: the control is disabled and keeps focus, counters hold at
 * the last committed batch, and the row says what is happening.
 */
export const CancelInProgress: Story = {
  args: {
    scenario: "runningScan",
    autoCancelMs: 1200,
    cancelLatencyMs: 60000,
    ...liveScan,
  },
};

/**
 * Cancelled import: committed rows remain in the grid, the row reports the
 * committed count with no total, and Retry is the only action.
 */
export const ImportCancelled: Story = {
  args: { scenario: "cancelled" },
};

/** Damaged catalog: one explicit recovery action. */
export const StoreRecoveryRequired: Story = { args: { scenario: "recovery" } };

/** Add folder rejected because an existing library already covers the folder. */
export const AddFolderOverlaps: Story = { args: { autoOpen: "overlap" } };

/** Selection mode in persistent mode: file actions disabled with a reason. */
export const PersistentActionsUnavailable: Story = {
  args: { initialSelection: true },
};

/**
 * Preview states from one metadata page: real JPEG/HEIC/TIFF tiles, a RAW
 * metadata tile (No preview), a file over the 32 MiB cap (Preview too large),
 * and a decode failure that falls back to metadata without a broken image.
 */
export const PreviewStates: Story = {
  args: { lastViewedSourceId: "src-pictures" },
};

/** Source unavailable: retained rows, Preview unavailable tiles, one action. */
export const PreviewUnavailable: Story = {
  args: { scenario: "missing", lastViewedSourceId: "src-pictures" },
};

export const LightTheme: Story = {
  args: { lastViewedSourceId: "src-books", theme: "light" },
};

export const PreviewStatesLight: Story = {
  args: { lastViewedSourceId: "src-pictures", theme: "light" },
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

export const NarrowImportCancelled: Story = {
  args: { scenario: "cancelled" },
  parameters: phone.viewport,
  globals: phone.globals,
};

export const NarrowPreviewStates: Story = {
  args: { lastViewedSourceId: "src-pictures" },
  parameters: phone.viewport,
  globals: phone.globals,
};
