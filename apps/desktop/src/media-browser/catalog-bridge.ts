// Production renderer bridge for the approved PX-02-T04 contract.
//
// The renderer names items and libraries by id only: no path, File, directory
// handle or asset URL crosses this boundary in either direction. The transport
// is injected so the contract can be exercised without a Tauri host.

import type { Library, MediaFolder, MediaItem } from "./model";

export const SCAN_EVENT = "scan:event";
export const SCAN_FINISHED = "scan:finished";
export const SCAN_ERROR = "scan:error";
export const LAST_LIBRARY_KEY = "pixierge.lastLibrarySourceId";
export const LAST_FOLDER_KEY = "pixierge.lastSelectedFolder";
/** Bounded depth for a remembered ancestor chain; deeper selections fall back. */
export const MAX_REMEMBERED_DEPTH = 64;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Local preference only: catalog ids, never a filesystem path. */
export type RememberedFolder = {
  sourceId: string;
  folderId: string;
  ancestors: string[];
};

export type Conflict = {
  sourceId: string;
  displayName: string;
  relation: "contains" | "contained_by";
};

export type ErrorEnvelope = {
  code: string;
  message: string;
  retryable: boolean;
  conflict?: Conflict;
  replacementToken?: string;
};

/** A rejection carrying the engine's approved envelope unchanged. */
export class CatalogError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly conflict?: Conflict;
  readonly replacementToken?: string;
  constructor(envelope: ErrorEnvelope) {
    super(envelope.message);
    this.name = "CatalogError";
    this.code = envelope.code;
    this.retryable = envelope.retryable;
    this.conflict = envelope.conflict;
    this.replacementToken = envelope.replacementToken;
  }
}

export type StoreStatus = {
  state: string;
  schemaVersion: number | null;
  detail?: string;
};

export type Capabilities = {
  fileActions: boolean;
  multipleRoots: boolean;
  rebuildAllowed?: boolean;
};

export type RootSummary = {
  sourceId: string;
  displayName: string;
  rootFolderId: string;
  availability: string;
  scanState: string;
  revision: number;
  folderCount: number;
  itemCount: number;
  lastScan: { id: string; state: string; finishedAt: string | null } | null;
};

export type CatalogStatusPayload = {
  status: "ok" | "recoveryRequired" | "unavailable";
  store: StoreStatus;
  capabilities: Capabilities;
  roots: RootSummary[];
};

export type FolderSummary = {
  id: string;
  parentId: string | null;
  name: string;
  relativePath: string;
  depth: number;
  childFolderCount: number;
  itemCount: number;
  descendantItemCount: number;
};

export type ItemSummary = {
  id: string;
  folderId: string;
  name: string;
  extension: string;
  byteSize: number;
  modifiedAt: string;
};

export type ListFoldersPayload = {
  folders: FolderSummary[];
  nextCursor: string | null;
  revision: number;
};

export type ListItemsPayload = {
  items: ItemSummary[];
  nextCursor: string | null;
  totalItems: number;
  revision: number;
};

export type FolderTrailSegment = { id: string; name: string };

export type SearchFilters = {
  filenameText?: string | null;
  folderPattern?: string | null;
};

export type SearchItemsPayload = {
  items: ItemSummary[];
  nextCursor: string | null;
  /** Exact first-page match total for this revision; cursor pages omit it. */
  totalMatches?: number;
  folderTrails: Record<string, FolderTrailSegment[]>;
  revision: number;
};

export type LocateCatalogItemRequest = {
  folderId: string;
  mode: "browse" | "search";
  filenameText?: string | null;
  folderPattern?: string | null;
  itemId?: string | null;
  cursor?: string | null;
  limit?: number;
};

export type LocateCatalogItemPayload = {
  found: boolean;
  items: ItemSummary[];
  totalItems: number;
  startIndex: number;
  revision: number;
  previousCursor: string | null;
  nextCursor: string | null;
  folderTrails: Record<string, FolderTrailSegment[]>;
};

export const SEARCH_PAGE_LIMIT = 100;

export type SourceView = {
  id: string;
  displayName: string;
  rootFolderId: string;
  availability: string;
  scanState: string;
  revision: number;
};

export type AddLibraryPayload =
  | {
      status: "registered";
      created: boolean;
      rootIdentity: "same" | "replaced";
      source: SourceView;
    }
  | { status: "cancelled" };

export type CancelScanPayload = {
  status: "cancelling" | "notRunning";
  jobId: string;
};

export type RebuildPayload = {
  status: "rebuilt";
  backupFileName: string;
  store: StoreStatus;
  roots: RootSummary[];
};

export type ScanEvent = {
  event: "scan.started" | "scan.progress";
  jobId: string;
  sourceId: string;
  runId: string;
  batchSize: number;
  phase: "discovery" | "commit";
  batch: number;
  foldersSeen: number;
  itemsSeen: number;
  itemsAdded: number;
  batchFolders: number;
  batchItems: number;
  partialReasons?: string[];
};

export type ScanDiagnostics = {
  hiddenEntries?: number;
  unsupportedFiles?: number;
  symlinks?: number;
  specialEntries?: number;
  unrepresentableEntries?: number;
  unreadableEntries?: number;
  unreadableFolders?: number;
  otherDeviceFolders?: number;
  cycleFolders?: number;
  pathLimitedFolders?: number;
  hardLinks?: number;
};

export type ScanOutcome = {
  state: "completed" | "partial" | "cancelled" | "failed" | "interrupted";
  jobId: string;
  sourceId: string;
  runId: string;
  reason?: "cancelled" | "superseded";
  errorCode?: string;
  foldersSeen: number;
  itemsSeen: number;
  itemsAdded: number;
  skipped: number;
  batchesCommitted: number;
  partialReasons: string[];
  revision: number;
  startedAt: string;
  finishedAt: string;
  /** Approved diagnostics: counts only, used to tell an unsupported-only folder apart. */
  diagnostics?: ScanDiagnostics;
};

export type ScanEnvelope = {
  jobId: string;
  sourceId: string;
  runId: string;
  seq: number;
  frame?: ScanEvent;
  outcome?: ScanOutcome;
  error?: ErrorEnvelope;
};

/** One job's observable state. Progress and failure never leak between jobs. */
export type ScanJob = {
  jobId: string;
  sourceId: string;
  runId: string;
  lastSeq: number;
  latest?: ScanEvent;
  outcome?: ScanOutcome;
  error?: ErrorEnvelope;
  terminal: boolean;
  stale: boolean;
};

type ScanListener = (job: ScanJob) => void;

const MAX_EARLY_ENVELOPES = 64;

/** Validates one wire envelope; anything malformed is ignored, not applied. */
export function parseScanEnvelope(raw: unknown): ScanEnvelope | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const bodies = ["frame", "outcome", "error"].filter(
    (key) => value[key] !== undefined,
  );
  if (
    typeof value.jobId !== "string" ||
    typeof value.sourceId !== "string" ||
    typeof value.runId !== "string" ||
    typeof value.seq !== "number" ||
    !Number.isInteger(value.seq) ||
    value.seq < 2 ||
    bodies.length !== 1
  )
    return null;
  return value as ScanEnvelope;
}

/**
 * Per-job delivery state. Envelopes that win the race against their own
 * `scan_source` promise are buffered and replayed in `seq` order; duplicates
 * and backwards frames are ignored; a gap marks the job stale; the first
 * terminal message is the last one applied.
 */
export class ScanRegistry {
  private jobs = new Map<string, ScanJob>();
  private early: ScanEnvelope[] = [];
  private listeners = new Set<ScanListener>();

  subscribe(listener: ScanListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Called with the invoke result of `scan_source`, which carries seq 1. */
  registerStarted(event: ScanEvent): ScanJob {
    const job: ScanJob = {
      jobId: event.jobId,
      sourceId: event.sourceId,
      runId: event.runId,
      lastSeq: 1,
      latest: event,
      terminal: false,
      stale: false,
    };
    this.jobs.set(job.jobId, job);
    const replay = this.early
      .filter((envelope) => envelope.jobId === job.jobId)
      .sort((left, right) => left.seq - right.seq);
    this.early = this.early.filter((envelope) => envelope.jobId !== job.jobId);
    for (const envelope of replay) this.apply(job, envelope);
    this.emit(job);
    return job;
  }

  receive(raw: unknown): void {
    const envelope = parseScanEnvelope(raw);
    if (!envelope) return;
    const job = this.jobs.get(envelope.jobId);
    if (!job) {
      this.early.push(envelope);
      if (this.early.length > MAX_EARLY_ENVELOPES) this.early.shift();
      return;
    }
    if (this.apply(job, envelope)) this.emit(job);
  }

  jobForSource(sourceId: string): ScanJob | undefined {
    // Map insertion order is registration order; the newest job owns the UI.
    let latest: ScanJob | undefined;
    for (const job of this.jobs.values()) {
      if (job.sourceId === sourceId) latest = job;
    }
    return latest;
  }

  job(jobId: string): ScanJob | undefined {
    return this.jobs.get(jobId);
  }

  private apply(job: ScanJob, envelope: ScanEnvelope): boolean {
    if (job.terminal) return false;
    if (envelope.seq <= job.lastSeq) return false;
    if (envelope.seq > job.lastSeq + 1) job.stale = true;
    job.lastSeq = envelope.seq;
    if (envelope.frame) job.latest = envelope.frame;
    if (envelope.outcome) {
      job.outcome = envelope.outcome;
      job.terminal = true;
    }
    if (envelope.error) {
      job.error = envelope.error;
      job.terminal = true;
    }
    return true;
  }

  private emit(job: ScanJob) {
    for (const listener of this.listeners) listener(job);
  }

  clear(): void {
    this.jobs.clear();
    this.early = [];
  }
}

/** The injected host: real Tauri in the app, a fake in tests. */
export type Transport = {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listen: (
    event: string,
    handler: (payload: unknown) => void,
  ) => Promise<() => void>;
};

function toCatalogError(error: unknown): CatalogError {
  if (error instanceof CatalogError) return error;
  if (
    error &&
    typeof error === "object" &&
    typeof (error as ErrorEnvelope).code === "string" &&
    typeof (error as ErrorEnvelope).message === "string"
  ) {
    return new CatalogError(error as ErrorEnvelope);
  }
  return new CatalogError({
    code: "BRIDGE_ERROR",
    message:
      error instanceof Error
        ? error.message
        : "The library could not be reached. Try again.",
    retryable: true,
  });
}

function toArrayBuffer(value: unknown): ArrayBuffer {
  if (value instanceof ArrayBuffer) return value;
  throw new CatalogError({
    code: "BRIDGE_ERROR",
    message: "The preview reply was not raw bytes.",
    retryable: true,
  });
}

export function createCatalogBridge(
  transport: Transport,
  readToken: () => string | null,
) {
  const registry = new ScanRegistry();
  let ready: Promise<void> | null = null;

  async function call<T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    const documentToken = readToken();
    if (!documentToken)
      throw new CatalogError({
        code: "SOURCE_EXPIRED",
        message: "Choose this folder again.",
        retryable: true,
      });
    try {
      return (await transport.invoke(command, {
        ...args,
        documentToken,
      })) as T;
    } catch (error) {
      throw toCatalogError(error);
    }
  }

  return {
    registry,
    /** Install the three listeners once, before any command is invoked. */
    ready(): Promise<void> {
      ready ??= (async () => {
        await transport.listen(SCAN_EVENT, (payload) =>
          registry.receive(payload),
        );
        await transport.listen(SCAN_FINISHED, (payload) =>
          registry.receive(payload),
        );
        await transport.listen(SCAN_ERROR, (payload) =>
          registry.receive(payload),
        );
      })();
      return ready;
    },
    catalogStatus: () => call<CatalogStatusPayload>("catalog_status"),
    listFolders: (
      sourceId: string,
      parentId: string | null = null,
      cursor: string | null = null,
    ) =>
      call<ListFoldersPayload>("list_folders", {
        sourceId,
        parentId,
        limit: 200,
        cursor,
      }),
    listItems: (folderId: string, limit = 500) =>
      call<ListItemsPayload>("list_items", { folderId, limit, cursor: null }),
    listMoreItems: (folderId: string, cursor: string, limit = 500) =>
      call<ListItemsPayload>("list_items", { folderId, limit, cursor }),
    searchItems: (
      folderId: string,
      filters: SearchFilters,
      cursor: string | null = null,
      limit = SEARCH_PAGE_LIMIT,
    ) =>
      call<SearchItemsPayload>("search_items", {
        folderId,
        filenameText: filters.filenameText ?? null,
        folderPattern: filters.folderPattern ?? null,
        limit,
        cursor,
      }),
    locateCatalogItem: (request: LocateCatalogItemRequest) =>
      call<LocateCatalogItemPayload>("locate_catalog_item", {
        folderId: request.folderId,
        mode: request.mode,
        filenameText: request.filenameText ?? null,
        folderPattern: request.folderPattern ?? null,
        itemId: request.itemId ?? null,
        limit: request.limit ?? SEARCH_PAGE_LIMIT,
        cursor: request.cursor ?? null,
      }),
    addLibrary: (replacementToken?: string) =>
      call<AddLibraryPayload>(
        "add_library",
        replacementToken ? { replacementToken } : {},
      ),
    async scanSource(sourceId: string): Promise<ScanEvent> {
      const started = await call<ScanEvent>("scan_source", { sourceId });
      registry.registerStarted(started);
      return started;
    },
    cancelScan: (jobId: string) =>
      call<CancelScanPayload>("cancel_scan", { jobId }),
    rebuildCatalog: () =>
      call<RebuildPayload>("rebuild_catalog", { confirm: "REBUILD" }),
    async readPreview(itemId: string): Promise<ArrayBuffer> {
      return toArrayBuffer(await call<unknown>("read_preview", { itemId }));
    },
  };
}

export type CatalogBridge = ReturnType<typeof createCatalogBridge>;

type TokenStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): TokenStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Best effort: restricted storage never blocks browsing. */
export function readRememberedSourceId(
  storage: TokenStorage | null = defaultStorage(),
): string | null {
  try {
    return storage?.getItem(LAST_LIBRARY_KEY) || null;
  } catch {
    return null;
  }
}

export function rememberSourceId(
  sourceId: string,
  storage: TokenStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(LAST_LIBRARY_KEY, sourceId);
  } catch {
    /* The session still works in memory. */
  }
}

export function clearRememberedSourceId(
  storage: TokenStorage | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(LAST_LIBRARY_KEY);
  } catch {
    /* The session still works in memory. */
  }
}

/** Rejects malformed, non-id or over-deep preferences; never accepts paths. */
export function parseRememberedFolder(
  raw: string | null | undefined,
): RememberedFolder | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const { sourceId, folderId, ancestors } = record;
  if (typeof sourceId !== "string" || !UUID.test(sourceId)) return null;
  if (typeof folderId !== "string" || !UUID.test(folderId)) return null;
  if (!Array.isArray(ancestors) || ancestors.length > MAX_REMEMBERED_DEPTH) {
    return null;
  }
  const chain: string[] = [];
  for (const entry of ancestors) {
    if (typeof entry !== "string" || !UUID.test(entry)) return null;
    if (entry === folderId || chain.includes(entry)) return null;
    chain.push(entry);
  }
  return { sourceId, folderId, ancestors: chain };
}

export function readRememberedFolder(
  storage: TokenStorage | null = defaultStorage(),
): RememberedFolder | null {
  try {
    return parseRememberedFolder(storage?.getItem(LAST_FOLDER_KEY));
  } catch {
    return null;
  }
}

/** True when a preference is present but may be malformed. */
export function hasRememberedFolder(
  storage: TokenStorage | null = defaultStorage(),
): boolean {
  try {
    return Boolean(storage?.getItem(LAST_FOLDER_KEY));
  } catch {
    return false;
  }
}

export function rememberFolder(
  selection: RememberedFolder,
  storage: TokenStorage | null = defaultStorage(),
): void {
  try {
    storage?.setItem(LAST_FOLDER_KEY, JSON.stringify(selection));
  } catch {
    /* The session still works in memory. */
  }
}

export function clearRememberedFolder(
  storage: TokenStorage | null = defaultStorage(),
): void {
  try {
    storage?.removeItem(LAST_FOLDER_KEY);
  } catch {
    /* The session still works in memory. */
  }
}

/**
 * The remembered library wins while it is still registered; otherwise the
 * first root; an empty list means the Add folder state.
 */
export function chooseStartupRoot(
  roots: RootSummary[],
  stored: string | null,
): RootSummary | null {
  if (!roots.length) return null;
  return roots.find((root) => root.sourceId === stored) ?? roots[0];
}

export function toMediaItem(item: ItemSummary): MediaItem {
  return {
    id: item.id,
    name: item.name,
    folderId: item.folderId,
    thumbnail: "",
    full: "",
    width: 0,
    height: 0,
    previewId: item.id,
    extension: item.extension,
  };
}

function toFolders(root: RootSummary, folders: FolderSummary[]): MediaFolder[] {
  const rootCount = Math.max(
    0,
    ...folders.map((folder) => folder.descendantItemCount),
    root.itemCount,
  );
  return [
    {
      id: root.rootFolderId,
      name: root.displayName,
      path: root.displayName,
      count: rootCount,
    },
    ...folders.map((folder) => ({
      id: folder.id,
      parentId: folder.parentId ?? root.rootFolderId,
      name: folder.name,
      path: folder.relativePath,
      count: folder.descendantItemCount,
    })),
  ];
}

/** Builds the browser's library shape from catalog payloads only. */
export function toLibrary(
  root: RootSummary,
  folders: FolderSummary[],
  items: ItemSummary[],
): Library {
  return { folders: toFolders(root, folders), items: items.map(toMediaItem) };
}
