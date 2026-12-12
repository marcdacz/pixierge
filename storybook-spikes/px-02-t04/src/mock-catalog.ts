/**
 * Private PX-02-T04 Storybook fixture.
 *
 * The shapes below mirror the approved PX-02-S01 command payloads
 * (`catalog_status`, `list_folders`, `list_items`, `ensure_source` error
 * envelope). There is no Tauri IPC, no SQLite and no filesystem access: this
 * adapter is a fixture-only stand-in, and preview URLs stand in for the PX-04
 * preview pipeline. Nothing here is production code.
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

/**
 * Live scan progress from the scan event stream. This is deliberately not part
 * of `catalog_status`/`source_state`: those payloads expose the run's state and
 * finish time only, with no counters and no total.
 */
export type ScanProgress = {
  sourceId: string;
  itemsAdded: number;
  itemsSeen: number;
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
  scanProgress: (sourceId: string) => ScanProgress | null;
  retryScan: (sourceId: string) => Promise<ScanSummary>;
  rebuild: () => Promise<CatalogStatus>;
};

export type CatalogBanner = {
  tone: "info" | "warning";
  title: string;
  detail: string;
  action: string | null;
};

type MockSource = {
  root: CatalogRoot;
  foldPath: string;
  folders: CatalogFolder[];
  items: Record<string, CatalogItem[]>;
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

/**
 * Preview URLs are a PX-04 concern. These paths point at the existing
 * Storybook photo fixture; `missing.jpg` does not exist, which is how the
 * shipped grid already renders "Preview unavailable".
 */
export function previewFor(
  item: CatalogItem,
  index: number,
  previewsAvailable: boolean,
  full = false,
): string {
  if (!previewsAvailable || item.name === "broken.jpg") return "/photos/missing.jpg";
  return `/photos/${index % 12}-${full ? "full" : "thumb"}.jpg`;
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
 * Scan banners only use data the read contract actually returns. The interrupted
 * copy is deliberately limited to "Import was interrupted." because `lastScan`
 * carries no counters; the persisted direct `itemCount` may be shown without a
 * total. Counters while scanning come from live scan events only.
 */
export function scanBanner(
  root: CatalogRoot | null,
  progress: ScanProgress | null = null,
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
  if (root.scanState === "running") {
    const live = progress?.sourceId === root.sourceId ? progress : null;
    return {
      tone: "info",
      title: live
        ? `Importing images — ${live.itemsAdded} of ${live.itemsSeen} indexed.`
        : "Importing images…",
      detail: "You can keep browsing.",
      action: null,
    };
  }
  return null;
}

function picturesSource(availability: Availability): MockSource {
  const rootFolder = "fld-pictures-root";
  const items: Record<string, CatalogItem[]> = {
    [rootFolder]: [
      makeItem(rootFolder, "one.jpg", "jpg", 20480),
      makeItem(rootFolder, "broken.jpg", "jpg", 17),
      makeItem(rootFolder, "capture.dng", "dng", 40000),
      makeItem(rootFolder, "photo.heic", "heic", 18000),
      makeItem(rootFolder, "scan.tiff", "tiff", 22000),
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
        itemCount: 5,
        descendantItemCount: 8,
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

function bulkSource(state: "running" | "interrupted", indexed: number): MockSource {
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
        finishedAt: null,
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
    items: {
      [rootFolder]: Array.from({ length: indexed }, (_, index) =>
        makeItem(
          rootFolder,
          `img-${String(index + 1).padStart(4, "0")}.png`,
          "png",
          12000 + index,
        ),
      ),
    },
  };
}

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
  | "recovery"
  | "empty";

export type MockOptions = {
  latencyMs?: number;
  retryingMs?: number;
  failFirstRetry?: boolean;
};

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createMockCatalog(
  scenario: MockScenario = "twoLibraries",
  { latencyMs = 320, retryingMs = 900, failFirstRetry = false }: MockOptions = {},
): CatalogAdapter {
  let sources: MockSource[] = [];
  let retryFailed = false;
  let store: CatalogStatus["store"] = { state: "ready", schemaVersion: 1 };
  let storeStatus: CatalogStatus["status"] = "ok";
  let liveProgress: ScanProgress | null = null;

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
    case "runningScan":
      sources = [bulkSource("running", 60)];
      liveProgress = { sourceId: "src-bulk", itemsAdded: 60, itemsSeen: 250 };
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

  return {
    async status() {
      await wait(latencyMs);
      return catalogStatus();
    },
    async folders(sourceId) {
      await wait(latencyMs / 2);
      return sources.find((source) => source.root.sourceId === sourceId)?.folders ?? [];
    },
    scanProgress(sourceId) {
      if (!liveProgress || liveProgress.sourceId !== sourceId) return null;
      return { ...liveProgress };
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
    async retryScan(sourceId) {
      const source = sources.find((entry) => entry.root.sourceId === sourceId);
      if (!source) return { itemsSeen: 0, itemsAdded: 0 };
      await wait(retryingMs);
      if (failFirstRetry && !retryFailed) {
        retryFailed = true;
        // Explicit retry only: the failed attempt leaves the run interrupted and
        // the committed rows untouched.
        throw new Error("The import couldn't start. Try again.");
      }
      source.root.scanState = "running";
      if (source.root.lastScan) source.root.lastScan.state = "running";
      const seen = 250;
      source.root.scanState = "completed";
      source.root.itemCount = seen;
      source.root.revision += 1;
      source.root.lastScan = {
        id: "scan-5",
        state: "completed",
        finishedAt: "2026-12-12T09:00:00Z",
      };
      const folder = source.folders[0];
      if (folder) folder.itemCount = seen;
      if (folder) folder.descendantItemCount = seen;
      for (const key of Object.keys(source.items)) source.items[key] = bulkItems(seen);
      return { itemsSeen: seen, itemsAdded: seen };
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
