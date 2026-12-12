/**
 * Private PX-02-T04 Storybook fixture.
 *
 * The shapes below mirror the approved PX-02-S01 command payloads
 * (`catalog_status`, `list_folders`, `list_items`, `ensure_source` error
 * envelope) plus the PX-02-T04 production contract additions under review
 * (`add_library` shape, `cancel_scan` result, the per-job scan envelope and
 * the preview limits). There is
 * no Tauri IPC, no SQLite and no filesystem access: this adapter is a
 * fixture-only stand-in. Nothing here is production code.
 */

export type Availability = "available" | "missing" | "denied" | "unknown";
export type ScanState =
  | "idle"
  | "running"
  | "completed"
  | "partial"
  | "cancelled"
  | "interrupted"
  | "failed";

export type CatalogScan = {
  id: string;
  state: ScanState;
  finishedAt: string | null;
};

/** Live counters carried by a `scan:event` frame, scoped to one job. */
export type ScanProgress = {
  jobId: string;
  sourceId: string;
  runId: string;
  seq: number;
  itemsAdded: number;
  itemsSeen: number;
};

/** Terminal message of one job, delivered once on `scan:finished`. */
export type ScanTerminal = {
  jobId: string;
  sourceId: string;
  runId: string;
  seq: number;
  state: "completed" | "cancelled" | "failed";
  reason?: "cancelled" | "superseded";
  errorCode?: string;
  itemsAdded: number;
  itemsSeen: number;
};

export type ScanFrame =
  | ({ kind: "progress" } & ScanProgress)
  | ({ kind: "terminal" } & ScanTerminal);

export type CancelResult = {
  status: "cancelling" | "notRunning";
  jobId: string;
};

export type CatalogRoot = {
  sourceId: string;
  displayName: string;
  rootFolderId: string;
  availability: Availability;
  scanState: ScanState;
  revision: number;
  folderCount: number;
  itemCount: number;
  lastScan: CatalogScan | null;
};

export type CatalogStatus = {
  status: "ok" | "recoveryRequired";
  store: {
    state: "ready" | "corrupt";
    schemaVersion: number | null;
    detail?: string;
  };
  capabilities: {
    fileActions: boolean;
    multipleRoots: boolean;
    rebuildAllowed?: boolean;
  };
  roots: CatalogRoot[];
};

export type CatalogFolder = {
  id: string;
  parentId: string | null;
  name: string;
  relativePath: string;
  depth: number;
  childFolderCount: number;
  itemCount: number;
  descendantItemCount: number;
};

export type CatalogItem = {
  id: string;
  folderId: string;
  name: string;
  extension: string;
  byteSize: number;
  modifiedAt: string;
};

export type CatalogConflict = {
  sourceId: string;
  displayName: string;
  relation: "contains" | "contained_by";
};

export type CatalogError = {
  code: "SOURCE_OVERLAPS" | "ACCESS_DENIED" | "STORE_UNAVAILABLE" | "STORE_CORRUPT";
  message: string;
  retryable: boolean;
  conflict?: CatalogConflict;
};

export type AddSourceResult = {
  created: boolean;
  sourceId: string;
};

export type ScanSummary = {
  itemsSeen: number;
  itemsAdded: number;
};

export type CatalogAdapter = {
  status: () => Promise<CatalogStatus>;
  folders: (sourceId: string) => Promise<CatalogFolder[]>;
  items: (folderId: string) => Promise<CatalogItem[]>;
  addFolder: (rootPath: string) => Promise<AddSourceResult | CatalogError>;
  /** Explicit retry: starts a new job and returns its started frame. */
  startScan: (sourceId: string) => Promise<{ jobId: string; sourceId: string }>;
  /** Addressed by `jobId` only, like the approved `cancel_scan`. */
  cancelScan: (jobId: string) => Promise<CancelResult>;
  /** One listener for the whole session, installed before any command. */
  subscribeScan: (listener: (frame: ScanFrame) => void) => () => void;
  rebuild: () => Promise<CatalogStatus>;
};

export type CatalogBanner = {
  tone: "info" | "warning";
  title: string;
  detail: string;
  action: string | null;
  /** Spinner while work is genuinely in flight; static otherwise. */
  pending?: boolean;
  cancel?: { label: string; disabled: boolean } | null;
};

type MockSource = {
  root: CatalogRoot;
  foldPath: string;
  folders: CatalogFolder[];
  items: Record<string, CatalogItem[]>;
  /** Total a scan of this source would import; fixtures only scan Bulk. */
  scanTotal?: number;
  /** Rebuilds the root folder's committed rows with stable ids. */
  nextItems?: (count: number) => CatalogItem[];
};

const PICTURES_FOLD = "/users/marcdacz/pictures";
const HOME_FOLD = "/users/marcdacz";

let sequence = 0;
function makeItem(
  folderId: string,
  name: string,
  extension: string,
  byteSize: number,
): CatalogItem {
  sequence += 1;
  return {
    id: `itm-${String(sequence).padStart(4, "0")}`,
    folderId,
    name,
    extension,
    byteSize,
    modifiedAt: "2026-12-10T22:41:07Z",
  };
}

export function pickStartupRoot(
  status: CatalogStatus,
  lastViewedSourceId: string | null | undefined,
): CatalogRoot | null {
  if (status.status !== "ok" || status.roots.length === 0) return null;
  if (lastViewedSourceId) {
    const lastViewed = status.roots.find(
      (root) => root.sourceId === lastViewedSourceId,
    );
    if (lastViewed) return lastViewed;
  }
  return status.roots[0];
}

/** Unavailable is not empty: the banner keeps the last known name and counts. */
export function availabilityBanner(root: CatalogRoot | null): CatalogBanner | null {
  if (!root) return null;
  if (root.availability === "denied") {
    return {
      tone: "warning",
      title: `${root.displayName} needs access again.`,
      detail: "Showing the last known items.",
      action: "Choose folder again",
    };
  }
  if (root.availability === "missing") {
    return {
      tone: "warning",
      title: `${root.displayName} has moved or can't be found.`,
      detail: "Showing the last known items.",
      action: "Find folder",
    };
  }
  return null;
}

/**
 * Scan banners only use data the read contract actually returns. The
 * interrupted copy is deliberately limited to "Import was interrupted."
 * because `lastScan` carries no counters; the persisted direct `itemCount`
 * may be shown without a total. Cancelling keeps the counters it has, and a
 * cancelled run reports committed work only. Counters while scanning come
 * from live scan events, never from `catalog_status`.
 */
export function scanBanner(
  root: CatalogRoot | null,
  progress: ScanProgress | null = null,
  cancelling = false,
): CatalogBanner | null {
  if (!root?.lastScan) return null;
  if (root.scanState === "interrupted") {
    return {
      tone: "warning",
      title: "Import was interrupted.",
      detail:
        root.itemCount > 0
          ? `${root.itemCount.toLocaleString()} images indexed.`
          : "Retry to finish importing.",
      action: "Retry import",
    };
  }
  if (root.scanState === "cancelled") {
    return {
      tone: "warning",
      title: "Import cancelled.",
      detail: `${root.itemCount.toLocaleString()} images indexed.`,
      action: "Retry import",
    };
  }
  if (root.scanState === "running") {
    const live = progress?.sourceId === root.sourceId ? progress : null;
    if (cancelling && live) {
      return {
        tone: "info",
        title: "Cancelling…",
        detail: `${live.itemsAdded} images indexed.`,
        action: null,
        pending: true,
        cancel: { label: "Cancel import", disabled: true },
      };
    }
    return {
      tone: "info",
      title: live
        ? `Importing images — ${live.itemsAdded} of ${live.itemsSeen} indexed.`
        : "Importing images…",
      detail: "You can keep browsing.",
      action: null,
      pending: true,
      // Cancel addresses a job id; without a live job frame there is nothing
      // to address, so the control is absent rather than fake.
      cancel: live ? { label: "Cancel import", disabled: false } : null,
    };
  }
  return null;
}

function picturesSource(availability: Availability): MockSource {
  const rootFolder = "fld-pictures-root";
  const items: Record<string, CatalogItem[]> = {
    [rootFolder]: [
      // Fixture coverage for the preview states under review.
      makeItem(rootFolder, "one.jpg", "jpg", 2_748_512),
      makeItem(rootFolder, "photo.heic", "heic", 3_145_728),
      makeItem(rootFolder, "scan.tiff", "tiff", 8_388_608),
      makeItem(rootFolder, "capture.dng", "dng", 25_165_824),
      makeItem(rootFolder, "huge.png", "png", 41_943_040),
      makeItem(rootFolder, "broken.jpg", "jpg", 1_024),
    ],
    "fld-pictures-sub": [
      makeItem("fld-pictures-sub", "two.png", "png", 8192),
      makeItem("fld-pictures-sub", "one.jpg", "jpg", 20480),
    ],
    "fld-pictures-cafe": [makeItem("fld-pictures-cafe", "café.jpg", "jpg", 4096)],
    "fld-pictures-empty": [],
  };
  return {
    foldPath: PICTURES_FOLD,
    root: {
      sourceId: "src-pictures",
      displayName: "Pictures",
      rootFolderId: rootFolder,
      availability,
      scanState: "completed",
      revision: 2,
      folderCount: 4,
      itemCount: items[rootFolder].length,
      lastScan: {
        id: "scan-1",
        state: "completed",
        finishedAt: "2026-12-11T09:15:41Z",
      },
    },
    folders: [
      {
        id: rootFolder,
        parentId: null,
        name: "Pictures",
        relativePath: "",
        depth: 0,
        childFolderCount: 3,
        itemCount: 6,
        descendantItemCount: 9,
      },
      {
        id: "fld-pictures-cafe",
        parentId: rootFolder,
        name: "Café",
        relativePath: "Café",
        depth: 1,
        childFolderCount: 0,
        itemCount: 1,
        descendantItemCount: 1,
      },
      {
        id: "fld-pictures-empty",
        parentId: rootFolder,
        name: "Empty",
        relativePath: "Empty",
        depth: 1,
        childFolderCount: 0,
        itemCount: 0,
        descendantItemCount: 0,
      },
      {
        id: "fld-pictures-sub",
        parentId: rootFolder,
        name: "Sub",
        relativePath: "Sub",
        depth: 1,
        childFolderCount: 0,
        itemCount: 2,
        descendantItemCount: 2,
      },
    ],
    items,
  };
}

function booksSource(availability: Availability = "available"): MockSource {
  const rootFolder = "fld-books-root";
  const items: Record<string, CatalogItem[]> = {
    [rootFolder]: [
      makeItem(rootFolder, "cover.jpg", "jpg", 12288),
      makeItem(rootFolder, "map.png", "png", 30000),
    ],
  };
  return {
    foldPath: "/users/marcdacz/books",
    root: {
      sourceId: "src-books",
      displayName: "Books",
      rootFolderId: rootFolder,
      availability,
      scanState: "completed",
      revision: 1,
      folderCount: 1,
      itemCount: items[rootFolder].length,
      lastScan: {
        id: "scan-2",
        state: "completed",
        finishedAt: "2026-12-11T09:20:04Z",
      },
    },
    folders: [
      {
        id: rootFolder,
        parentId: null,
        name: "Books",
        relativePath: "",
        depth: 0,
        childFolderCount: 0,
        itemCount: 2,
        descendantItemCount: 2,
      },
    ],
    items,
  };
}

/** Stable ids, so committing more batches never renumbers retained rows. */
function bulkItems(count: number): CatalogItem[] {
  const folderId = "fld-bulk-root";
  return Array.from({ length: count }, (_, index) => ({
    id: `itm-bulk-${String(index + 1).padStart(3, "0")}`,
    folderId,
    name: `img-${String(index + 1).padStart(4, "0")}.png`,
    extension: "png",
    byteSize: 12000 + index,
    modifiedAt: "2026-12-10T22:41:07Z",
  }));
}

function bulkSource(
  state: "running" | "interrupted" | "cancelled",
  indexed: number,
): MockSource {
  const rootFolder = "fld-bulk-root";
  return {
    foldPath: "/users/marcdacz/bulk",
    root: {
      sourceId: "src-bulk",
      displayName: "Bulk",
      rootFolderId: rootFolder,
      availability: "available",
      scanState: state,
      revision: 1,
      folderCount: 1,
      itemCount: indexed,
      lastScan: {
        id: "scan-3",
        state,
        finishedAt:
          state === "running" ? null : "2026-12-12T02:14:11Z",
      },
    },
    folders: [
      {
        id: rootFolder,
        parentId: null,
        name: "Bulk",
        relativePath: "",
        depth: 0,
        childFolderCount: 0,
        itemCount: indexed,
        descendantItemCount: indexed,
      },
    ],
    items: { [rootFolder]: bulkItems(indexed) },
    scanTotal: 250,
    nextItems: bulkItems,
  };
}

function tripsSource(): MockSource {
  const rootFolder = "fld-trips-root";
  const items: Record<string, CatalogItem[]> = {
    [rootFolder]: [
      makeItem(rootFolder, "coast.jpg", "jpg", 21000),
      makeItem(rootFolder, "ridge.heic", "heic", 19000),
      makeItem(rootFolder, "camp.png", "png", 9000),
    ],
  };
  return {
    foldPath: "/users/marcdacz/trips",
    root: {
      sourceId: "src-trips",
      displayName: "Trips",
      rootFolderId: rootFolder,
      availability: "available",
      scanState: "completed",
      revision: 1,
      folderCount: 1,
      itemCount: 3,
      lastScan: {
        id: "scan-4",
        state: "completed",
        finishedAt: "2026-12-12T08:00:00Z",
      },
    },
    folders: [
      {
        id: rootFolder,
        parentId: null,
        name: "Trips",
        relativePath: "",
        depth: 0,
        childFolderCount: 0,
        itemCount: 3,
        descendantItemCount: 3,
      },
    ],
    items,
  };
}

export type MockScenario =
  | "twoLibraries"
  | "singleLibrary"
  | "permissionDenied"
  | "missing"
  | "interrupted"
  | "runningScan"
  | "cancelled"
  | "recovery"
  | "empty";

export type MockOptions = {
  latencyMs?: number;
  retryingMs?: number;
  scanTickMs?: number;
  cancelLatencyMs?: number;
  failFirstRetry?: boolean;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type MockJob = {
  jobId: string;
  sourceId: string;
  runId: string;
  seq: number;
  itemsSeen: number;
  itemsAdded: number;
  total: number;
  state: "running" | "cancelling";
  timer: ReturnType<typeof setInterval> | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
};

export function createMockCatalog(
  scenario: MockScenario = "twoLibraries",
  {
    latencyMs = 320,
    retryingMs = 900,
    scanTickMs = 2500,
    cancelLatencyMs = 900,
    failFirstRetry = false,
  }: MockOptions = {},
): CatalogAdapter {
  let sources: MockSource[] = [];
  let retryFailed = false;
  let store: CatalogStatus["store"] = { state: "ready", schemaVersion: 1 };
  let storeStatus: CatalogStatus["status"] = "ok";
  const listeners = new Set<(frame: ScanFrame) => void>();
  let job: MockJob | null = null;
  let jobSeq = 0;

  switch (scenario) {
    case "twoLibraries":
      sources = [picturesSource("available"), booksSource()];
      break;
    case "singleLibrary":
      sources = [picturesSource("available")];
      break;
    case "permissionDenied":
      sources = [picturesSource("denied"), booksSource()];
      break;
    case "missing":
      sources = [picturesSource("missing"), booksSource()];
      break;
    case "interrupted":
      sources = [bulkSource("interrupted", 100)];
      break;
    case "cancelled":
      sources = [bulkSource("cancelled", 100)];
      break;
    case "runningScan":
      sources = [bulkSource("running", 60)];
      break;
    case "recovery":
      storeStatus = "recoveryRequired";
      store = {
        state: "corrupt",
        schemaVersion: null,
        detail: "The library store failed its integrity check at startup.",
      };
      sources = [];
      break;
    case "empty":
      sources = [];
      break;
  }

  const catalogStatus = (): CatalogStatus => ({
    status: storeStatus,
    store,
    capabilities: {
      fileActions: false,
      multipleRoots: true,
      ...(storeStatus === "recoveryRequired" ? { rebuildAllowed: true } : {}),
    },
    roots: sources.map((source) => source.root),
  });

  const sourceFor = (sourceId: string) =>
    sources.find((source) => source.root.sourceId === sourceId) ?? null;

  function emit(frame: ScanFrame) {
    for (const listener of listeners) listener(frame);
  }

  function publish(active: MockJob, source: MockSource) {
    active.seq += 1;
    source.root.itemCount = active.itemsAdded;
    source.root.scanState = "running";
    if (source.root.lastScan) {
      source.root.lastScan.state = "running";
      source.root.lastScan.finishedAt = null;
    }
    const folder = source.folders[0];
    if (folder) {
      folder.itemCount = active.itemsAdded;
      folder.descendantItemCount = active.itemsAdded;
    }
    if (folder && source.nextItems) {
      source.items[folder.id] = source.nextItems(active.itemsAdded);
    }
    emit({
      kind: "progress",
      jobId: active.jobId,
      sourceId: active.sourceId,
      runId: active.runId,
      seq: active.seq,
      itemsAdded: active.itemsAdded,
      itemsSeen: active.itemsSeen,
    });
  }

  function finalize(
    active: MockJob,
    source: MockSource,
    state: "completed" | "cancelled",
  ) {
    if (active.timer) clearInterval(active.timer);
    if (active.stopTimer) clearTimeout(active.stopTimer);
    active.timer = null;
    active.stopTimer = null;
    source.root.itemCount = active.itemsAdded;
    source.root.scanState = state;
    source.root.revision += 1;
    source.root.lastScan = {
      id: source.root.lastScan?.id ?? `scan-${active.runId}`,
      state,
      finishedAt: "2026-12-12T02:14:11Z",
    };
    active.seq += 1;
    emit({
      kind: "terminal",
      jobId: active.jobId,
      sourceId: active.sourceId,
      runId: active.runId,
      seq: active.seq,
      state,
      ...(state === "cancelled"
        ? { reason: "cancelled" as const, errorCode: "SCAN_CANCELLED" }
        : {}),
      itemsAdded: active.itemsAdded,
      itemsSeen: active.itemsSeen,
    });
    if (job === active) job = null;
  }

  function tick(active: MockJob, source: MockSource) {
    // A stop that lands before this batch wins: nothing is committed after it.
    if (active.state !== "running") return;
    active.itemsSeen = Math.min(active.total, active.itemsSeen + 60);
    active.itemsAdded = Math.min(active.itemsSeen, active.itemsAdded + 50);
    publish(active, source);
    if (active.itemsAdded >= active.total) finalize(active, source, "completed");
  }

  function beginJob(source: MockSource): MockJob {
    jobSeq += 1;
    const active: MockJob = {
      jobId: `job-${jobSeq}`,
      sourceId: source.root.sourceId,
      runId: `run-${jobSeq}`,
      seq: 1,
      itemsSeen: source.root.itemCount + 60,
      itemsAdded: source.root.itemCount,
      total: source.scanTotal ?? 250,
      state: "running",
      timer: null,
      stopTimer: null,
    };
    active.timer = setInterval(() => tick(active, source), scanTickMs);
    job = active;
    return active;
  }

  // A running fixture models a job that started before this session attached.
  if (scenario === "runningScan" && sources[0]) beginJob(sources[0]);

  return {
    async status() {
      await wait(latencyMs);
      return catalogStatus();
    },
    async folders(sourceId) {
      await wait(latencyMs / 2);
      return sourceFor(sourceId)?.folders ?? [];
    },
    async items(folderId) {
      await wait(latencyMs / 2);
      for (const source of sources) {
        const items = source.items[folderId];
        if (items) return [...items];
      }
      return [];
    },
    async addFolder(rootPath) {
      await wait(latencyMs);
      const fold = rootPath.replace(/\/+$/, "").toLowerCase();
      const existing = sources.find(
        (source) =>
          source.foldPath === fold ||
          fold.startsWith(`${source.foldPath}/`) ||
          source.foldPath.startsWith(`${fold}/`),
      );
      if (existing) {
        if (existing.foldPath === fold) {
          return { created: false, sourceId: existing.root.sourceId };
        }
        return {
          code: "SOURCE_OVERLAPS",
          message: `This folder overlaps "${existing.root.displayName}". Choose a different folder.`,
          retryable: false,
          conflict: {
            sourceId: existing.root.sourceId,
            displayName: existing.root.displayName,
            relation: fold.startsWith(`${existing.foldPath}/`)
              ? "contained_by"
              : "contains",
          },
        };
      }
      const trips = tripsSource();
      if (!sources.some((source) => source.root.sourceId === trips.root.sourceId)) {
        sources = [...sources, trips];
      }
      return { created: true, sourceId: trips.root.sourceId };
    },
    async startScan(sourceId) {
      const source = sourceFor(sourceId);
      if (!source) throw new Error("This library entry no longer exists.");
      await wait(retryingMs);
      if (failFirstRetry && !retryFailed) {
        retryFailed = true;
        // Explicit retry only: the failed attempt leaves the run interrupted
        // and the committed rows untouched.
        throw new Error("The import couldn't start. Try again.");
      }
      if (job && job.sourceId === sourceId) {
        return { jobId: job.jobId, sourceId };
      }
      const active = beginJob(source);
      return { jobId: active.jobId, sourceId };
    },
    async cancelScan(jobId) {
      await wait(latencyMs / 4);
      if (!job || job.jobId !== jobId || job.state !== "running") {
        return { status: "notRunning", jobId };
      }
      const active = job;
      const source = sourceFor(active.sourceId);
      active.state = "cancelling";
      if (active.timer) clearInterval(active.timer);
      active.timer = null;
      active.stopTimer = setTimeout(() => {
        if (source) finalize(active, source, "cancelled");
      }, cancelLatencyMs);
      return { status: "cancelling", jobId };
    },
    subscribeScan(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async rebuild() {
      await wait(latencyMs);
      if (storeStatus !== "recoveryRequired") {
        throw new Error("The library store is healthy.");
      }
      storeStatus = "ok";
      store = { state: "ready", schemaVersion: 1 };
      sources = [];
      return catalogStatus();
    },
  };
}

/** Fixture isolation guard for the contract test: no File objects or blob URLs. */
export function fixtureItems(): CatalogItem[] {
  return [
    picturesSource("available"),
    booksSource(),
    bulkSource("interrupted", 100),
    tripsSource(),
  ].flatMap((source) => Object.values(source.items).flat());
}

/** Read-contract guard: fixture roots must not carry scan counters. */
export function fixtureRoots(): CatalogRoot[] {
  return [
    picturesSource("available").root,
    booksSource().root,
    bulkSource("interrupted", 100).root,
    tripsSource().root,
  ];
}
