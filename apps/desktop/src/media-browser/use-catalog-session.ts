import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CatalogError,
  chooseStartupRoot,
  clearRememberedFolder,
  clearRememberedSourceId,
  hasRememberedFolder,
  MAX_REMEMBERED_DEPTH,
  readRememberedFolder,
  readRememberedSourceId,
  rememberFolder,
  rememberSourceId,
  SEARCH_PAGE_LIMIT,
  toMediaItem,
  type AddLibraryPayload,
  type CatalogBridge,
  type CatalogStatusPayload,
  type Conflict,
  type FolderSummary,
  type FolderTrailSegment,
  type ItemSummary,
  type ListFoldersPayload,
  type ListItemsPayload,
  type LocateCatalogItemPayload,
  type RememberedFolder,
  type RootSummary,
  type SearchItemsPayload,
} from "./catalog-bridge";
import { PreviewCache } from "./catalog-preview";
import type { Library, MediaFolder, MediaItem } from "./model";
import { parseSearchQuery, SEARCH_DEBOUNCE_MS } from "./search-query";

export type CatalogPhase =
  | "idle"
  | "loading"
  | "ready"
  | "empty"
  | "recoveryRequired"
  | "unavailable"
  | "error";

export type ScanStatus = {
  sourceId: string;
  jobId?: string;
  phase?: "discovery" | "commit";
  itemsAdded: number;
  itemsSeen: number;
  state:
    | "running"
    | "cancelling"
    | "completed"
    | "partial"
    | "cancelled"
    | "failed"
    | "interrupted";
  reason?: string;
  errorCode?: string;
  /** Why the engine counted the terminal run as partial. */
  partialReasons?: string[];
  /** True when the job ended without a terminal envelope (unfinalised). */
  unfinalized?: boolean;
  /** Files the last terminal scan skipped because the extension is unsupported. */
  unsupportedFiles?: number;
};

export type ReplacementPrompt = {
  token: string;
  message: string;
  displayName?: string;
};

const EMPTY: Library = { folders: [], items: [] };

function messageOf(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "The library could not be reached. Try again.";
}

function scanStatusOf(root: RootSummary): ScanStatus | null {
  // The persisted run state survives a reopen: cancelled, partial and failed
  // runs keep their recovery banner instead of disappearing.
  const state = root.lastScan?.state ?? root.scanState;
  if (
    state === "interrupted" ||
    state === "cancelled" ||
    state === "partial" ||
    state === "failed"
  ) {
    return {
      sourceId: root.sourceId,
      state,
      jobId: root.lastScan?.id,
      itemsAdded: root.itemCount,
      itemsSeen: root.itemCount,
    };
  }
  return null;
}

export type CatalogRecovery = {
  message: string;
  kind: "folder" | "refresh" | "startup";
  folderId?: string;
  /** True when the failed operation was a child-page "Load more". */
  more?: boolean;
  /** The failed read: the folder's item page or one of its child pages. */
  read?: "items" | "children";
  sourceId?: string;
  /**
   * Monotonic id of the operation that raised this banner. A read that
   * answers after a newer folder operation started must not replace it.
   */
  op?: number;
};

export type SearchStatus = "idle" | "loading" | "ready" | "error";
export type SearchPageStatus = "idle" | "loading" | "error";
export type SearchPageDirection = "previous" | "next";

export type SearchApplied = {
  folderId: string;
  raw: string;
  filenameText: string | null;
  folderPattern: string | null;
};

export type SearchReturnPoint = {
  folderId: string;
  query: string;
  itemId: string;
};

export type RestoringSearch = SearchReturnPoint & { token: number };

export type CatalogSearchState = {
  items: MediaItem[];
  trails: Record<string, FolderTrailSegment[]>;
  /** Exact first-page total retained for the current result revision. */
  total: number | null;
  nextCursor: string | null;
  previousCursor: string | null;
  cursorKind: "search" | "locate" | null;
  anchorItemId: string | null;
  windowStartIndex: number;
  revision: number | null;
  status: SearchStatus;
  error: string;
  errorCode: string;
  pageStatus: SearchPageStatus;
  pageError: string;
  pageDirection: SearchPageDirection;
  applied: SearchApplied | null;
  restoring: RestoringSearch | null;
  /** Result item id the UI must scroll to and focus without selecting. */
  focusItemId: string | null;
  /** Monotonic signal used to move focus back to the search field. */
  focusSearchRequest: number;
  feedback: string;
  queryError: string;
  queryErrorCode: string;
  stalePaused: boolean;
};

export type RevealState = {
  targetId: string;
  folderId: string;
  status: "loading" | "focus" | "missing" | "budget" | "error";
  token: number;
  cursor?: string;
  message?: string;
};

/** Maximum browse pages one reveal operation may read (500 rows per page). */
export const REVEAL_PAGE_BUDGET = 100;
/** Maximum search pages one automatic Back-to-search restore may read. */
export const RETURN_SEARCH_PAGE_BUDGET = 20;
/** Largest approved search page, used to shorten the automatic restore walk. */
export const RETURN_SEARCH_PAGE_LIMIT = 500;
/** Item-anchored locate window size; adjacent windows use the same limit. */
export const LOCATE_PAGE_LIMIT = 100;
/** One reload at the current revision; repeated changes stop with feedback. */
export const MAX_STALE_RECOVERIES = 1;

type OperationBudget = {
  token: number;
  pagesUsed: number;
  staleRecoveries: number;
};

function emptySearch(previous?: CatalogSearchState): CatalogSearchState {
  return {
    items: [],
    trails: {},
    total: null,
    nextCursor: null,
    previousCursor: null,
    cursorKind: null,
    anchorItemId: null,
    windowStartIndex: 0,
    revision: null,
    status: "idle",
    error: "",
    errorCode: "",
    pageStatus: "idle",
    pageError: "",
    pageDirection: "next",
    applied: null,
    restoring: null,
    focusItemId: null,
    focusSearchRequest: previous?.focusSearchRequest ?? 0,
    feedback: "",
    queryError: "",
    queryErrorCode: "",
    stalePaused: false,
  };
}

export type FolderPage = {
  folders: FolderSummary[];
  nextCursor: string | null;
};

/** Roots are top-level folders; every loaded page contributes its children. */
function libraryFolders(
  roots: RootSummary[],
  pages: Record<string, FolderPage>,
): MediaFolder[] {
  const byId = new Map<string, MediaFolder>();
  for (const entry of roots) {
    byId.set(entry.rootFolderId, {
      id: entry.rootFolderId,
      name: entry.displayName,
      path: entry.displayName,
      count: entry.itemCount,
      childCount: entry.folderCount,
    });
  }
  for (const page of Object.values(pages)) {
    for (const folder of page.folders) {
      byId.set(folder.id, {
        id: folder.id,
        parentId: folder.parentId ?? undefined,
        name: folder.name,
        path: folder.relativePath,
        count: folder.descendantItemCount,
        childCount: folder.childFolderCount,
      });
    }
  }
  return [...byId.values()];
}

/** Ancestors of a loaded folder, root-child first; null if the chain broke. */
export function folderAncestors(
  pages: Record<string, FolderPage>,
  rootFolderId: string,
  folderId: string,
): string[] | null {
  if (folderId === rootFolderId) return [];
  const parentOf = new Map<string, string>();
  for (const [parentId, page] of Object.entries(pages)) {
    for (const folder of page.folders) {
      parentOf.set(folder.id, folder.parentId ?? parentId);
    }
  }
  const chain: string[] = [];
  const seen = new Set([folderId]);
  let current = folderId;
  for (let depth = 0; depth < MAX_REMEMBERED_DEPTH; depth++) {
    const parent = parentOf.get(current);
    if (!parent) return null;
    if (parent === rootFolderId) return chain.reverse();
    if (seen.has(parent)) return null;
    seen.add(parent);
    chain.push(parent);
    current = parent;
  }
  return null;
}

/** Bounded paging inside one known level (200 rows per request). */
export const MAX_RESTORE_PAGES = 10;
/** Hard cap on host reads for one restore, including page walks. */
export const MAX_RESTORE_READS = 160;

type LevelPage = { folders: FolderSummary[]; nextCursor: string | null };
type LevelResult =
  | { kind: "found"; page: LevelPage }
  | { kind: "missing" }
  | { kind: "inconclusive" };

/**
 * Reads one known level only, following its cursor until the wanted child
 * appears. A completed cursor with no match is conclusive; repeated cursors,
 * budgets and aborts are inconclusive and never delete the preference.
 */
async function findInLevel(
  bridge: CatalogBridge,
  sourceId: string,
  rootFolderId: string,
  parentId: string,
  first: ListFoldersPayload,
  wanted: string,
  budget: { reads: number },
  signal?: AbortSignal,
): Promise<LevelResult> {
  const belongs = (folder: FolderSummary) =>
    folder.id === wanted &&
    (folder.parentId
      ? folder.parentId === parentId
      : parentId === rootFolderId);
  let folders = [...first.folders];
  let nextCursor = first.nextCursor;
  const seen = new Set<string>();
  let pagesRead = 0;
  while (!folders.some(belongs)) {
    if (signal?.aborted) return { kind: "inconclusive" };
    if (!nextCursor) return { kind: "missing" };
    if (
      seen.has(nextCursor) ||
      pagesRead >= MAX_RESTORE_PAGES ||
      budget.reads <= 0
    ) {
      return { kind: "inconclusive" };
    }
    seen.add(nextCursor);
    pagesRead++;
    budget.reads--;
    // The first page of a root level was read with a null parent; keep the
    // same query shape so the host cursor stays valid.
    const queryParent = parentId === rootFolderId ? null : parentId;
    const page = await bridge.listFolders(sourceId, queryParent, nextCursor);
    if (signal?.aborted) return { kind: "inconclusive" };
    folders = [...folders, ...page.folders];
    nextCursor = page.nextCursor;
  }
  return { kind: "found", page: { folders, nextCursor } };
}

export type BranchResult =
  | {
      outcome: "restored";
      pages: Record<string, FolderPage>;
      folderId: string;
    }
  | { outcome: "missing" }
  | { outcome: "inconclusive" };

/**
 * Walks a known root-to-target id chain through bounded child pages. Each id
 * must be found as the child of the previous one on this branch only.
 */
export async function walkRestoredBranch(
  bridge: CatalogBridge,
  sourceId: string,
  rootFolderId: string,
  rootPage: ListFoldersPayload,
  chain: string[],
  signal?: AbortSignal,
): Promise<BranchResult> {
  const budget = { reads: MAX_RESTORE_READS };
  const pages: Record<string, FolderPage> = {
    [rootFolderId]: {
      folders: rootPage.folders,
      nextCursor: rootPage.nextCursor,
    },
  };
  let parent = rootFolderId;
  let page = rootPage;
  for (const id of chain) {
    const level = await findInLevel(
      bridge,
      sourceId,
      rootFolderId,
      parent,
      page,
      id,
      budget,
      signal,
    );
    if (level.kind !== "found") return { outcome: level.kind };
    pages[parent] = level.page;
    const target = id === chain[chain.length - 1];
    if (signal?.aborted) return { outcome: "inconclusive" };
    if (budget.reads <= 0) {
      // The target itself is known; only its child page is skipped.
      return target
        ? { outcome: "restored", pages, folderId: id }
        : { outcome: "inconclusive" };
    }
    budget.reads--;
    const child = await bridge.listFolders(sourceId, id);
    if (signal?.aborted) return { outcome: "inconclusive" };
    pages[id] = { folders: child.folders, nextCursor: child.nextCursor };
    if (target) return { outcome: "restored", pages, folderId: id };
    page = child;
    parent = id;
  }
  return { outcome: "inconclusive" };
}

export type RestoreResult = {
  pages: Record<string, FolderPage>;
  folderId: string;
  outcome: "restored" | "missing" | "inconclusive";
};

/**
 * Reopens a remembered folder through the existing bounded child pages: every
 * stored id must appear as the child of the previous one, otherwise the root
 * is the safe answer. No path is stored or inferred.
 */
export async function restoreFolderPages(
  bridge: CatalogBridge,
  sourceId: string,
  rootFolderId: string,
  rootPage: ListFoldersPayload,
  saved: RememberedFolder | null,
  signal?: AbortSignal,
): Promise<RestoreResult> {
  const pages: Record<string, FolderPage> = {
    [rootFolderId]: {
      folders: rootPage.folders,
      nextCursor: rootPage.nextCursor,
    },
  };
  if (!saved) return { pages, folderId: rootFolderId, outcome: "missing" };
  if (saved.sourceId !== sourceId || saved.folderId === rootFolderId) {
    return { pages, folderId: rootFolderId, outcome: "missing" };
  }
  const chain = [...saved.ancestors, saved.folderId];
  if (chain.length > MAX_REMEMBERED_DEPTH + 1) {
    return { pages, folderId: rootFolderId, outcome: "inconclusive" };
  }
  const walked = await walkRestoredBranch(
    bridge,
    sourceId,
    rootFolderId,
    rootPage,
    chain,
    signal,
  );
  if (walked.outcome === "restored") return walked;
  return { pages, folderId: rootFolderId, outcome: walked.outcome };
}

/**
 * The durable-library session: startup restore, multi-root switching, native
 * Add folder, bounded folder/item pages, explicit scan/cancel/retry and
 * preview reads. Scan state is keyed by source, so frames for a library that
 * is not on screen never change the visible grid or counts.
 */
export function useCatalogSession(
  enabled: boolean,
  bridge: CatalogBridge,
): {
  phase: CatalogPhase;
  library: Library;
  root: RootSummary | null;
  roots: RootSummary[];
  selected: string;
  totalItems: number;
  error: string;
  notice: string;
  scan: ScanStatus | null;
  overlap: Conflict | null;
  replacement: ReplacementPrompt | null;
  busy: boolean;
  fileActions: boolean;
  recovery: CatalogRecovery | null;
  cancelPending: boolean;
  canRebuildStore: boolean;
  previewCache: PreviewCache;
  search: string;
  setSearch: (value: string) => void;
  appliedSearch: string;
  searchPending: boolean;
  searchActive: boolean;
  searchBusy: boolean;
  searchItems: MediaItem[];
  searchTrails: Record<string, FolderTrailSegment[]>;
  searchTotal: number | null;
  searchNextCursor: string | null;
  searchPreviousCursor: string | null;
  searchPageDirection: SearchPageDirection;
  searchRevision: number | null;
  searchStatus: SearchStatus;
  searchError: string;
  searchErrorCode: string;
  searchPageStatus: SearchPageStatus;
  searchPageError: string;
  searchApplied: SearchApplied | null;
  searchReturn: SearchReturnPoint | null;
  searchFocusItemId: string | null;
  searchFocusRequest: number;
  searchFeedback: string;
  searchQueryError: string;
  searchStalePaused: boolean;
  searchRestoring: boolean;
  reveal: RevealState | null;
  revealFocusId: string | null;
  loadMoreSearch: (force?: boolean) => Promise<void>;
  loadPreviousSearch: () => Promise<void>;
  browsePreviousCursor: string | null;
  browseNextCursor: string | null;
  browseStartIndex: number | null;
  loadBrowseWindow: (direction: "previous" | "next") => Promise<void>;
  retrySearch: () => void;
  retrySearchPage: () => void;
  retryReveal: () => void;
  acknowledgeRevealFocus: (itemId: string) => void;
  acknowledgeSearchFocus: (itemId: string) => void;
  openSearchResultFolder: (
    folderId: string,
    itemId: string,
    destination: boolean,
  ) => void;
  returnToSearch: () => void;
  addFolder: () => Promise<void>;
  confirmReplacement: () => Promise<void>;
  dismissReplacement: () => void;
  cancelImport: () => Promise<void>;
  retryImport: () => Promise<void>;
  selectFolder: (folderId: string) => Promise<boolean>;
  expandFolder: (folderId: string) => Promise<void>;
  loadMoreFolders: (folderId: string) => Promise<void>;
  folderCursors: Record<string, string>;
  switchRoot: (sourceId: string) => Promise<void>;
  openOverlap: () => Promise<void>;
  dismissOverlap: () => void;
  rebuild: () => Promise<void>;
  retryStartup: () => Promise<void>;
  retryRecovery: () => Promise<void>;
} {
  const [phase, setPhase] = useState<CatalogPhase>(
    enabled ? "loading" : "idle",
  );
  const [library, setLibrary] = useState<Library>(EMPTY);
  const [roots, setRoots] = useState<RootSummary[]>([]);
  const [root, setRoot] = useState<RootSummary | null>(null);
  const [selected, setSelected] = useState("");
  const [totalItems, setTotalItems] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scans, setScans] = useState<Record<string, ScanStatus>>({});
  const [overlap, setOverlap] = useState<Conflict | null>(null);
  const [replacement, setReplacement] = useState<ReplacementPrompt | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [fileActions, setFileActions] = useState(false);
  const [recovery, setRecoveryState] = useState<CatalogRecovery | null>(null);
  /**
   * The banner shown to the user, mirrored in the same step it is published.
   * A refresh uses it to check who owns the current recovery.
   */
  const recoveryRef = useRef<CatalogRecovery | null>(null);
  const [pendingCancelJob, setPendingCancelJob] = useState<string | null>(null);
  const pendingCancelJobRef = useRef<string | null>(null);
  const [canRebuildStore, setCanRebuildStore] = useState(false);
  const [folderPages, setFolderPages] = useState<Record<string, FolderPage>>(
    {},
  );
  const [searchInput, setSearchInputState] = useState("");
  const [appliedSearchRaw, setAppliedSearchRaw] = useState("");
  const [searchReloadKey, setSearchReloadKey] = useState(0);
  const [searchState, setSearchState] = useState<CatalogSearchState>(() =>
    emptySearch(),
  );
  const searchStateRef = useRef<CatalogSearchState>(emptySearch());
  const searchInputRef = useRef("");
  const appliedSearchRawRef = useRef("");
  const searchInputToken = useRef(0);
  const searchLoadSeq = useRef(0);
  const searchPageSeq = useRef(0);
  const searchPageInFlight = useRef(false);
  const searchSnapshotRef = useRef<{
    state: CatalogSearchState;
    folderId: string;
  } | null>(null);
  const staleReloadRef = useRef(false);
  const [searchReturn, setSearchReturnState] =
    useState<SearchReturnPoint | null>(null);
  const searchReturnRef = useRef<SearchReturnPoint | null>(null);
  const restoringToken = useRef(0);
  const [reveal, setRevealState] = useState<RevealState | null>(null);
  const revealRef = useRef<RevealState | null>(null);
  const revealToken = useRef(0);
  const pendingRevealRef = useRef<{
    targetId: string;
    folderId: string;
    token: number;
  } | null>(null);
  const revealBudgetRef = useRef<OperationBudget | null>(null);
  const continueRevealRef = useRef<
    | ((
        request: { targetId: string; folderId: string; token: number },
        startCursor: string,
        ticket: number,
        sourceId: string,
        startRevision: number,
        generation: number,
        budget: OperationBudget,
      ) => Promise<void>)
    | null
  >(null);
  const restoreBudgetRef = useRef<OperationBudget | null>(null);
  const browseNextCursorRef = useRef<string | null>(null);
  const browseGeneration = useRef(0);
  const browseRevision = useRef<number | null>(null);
  const [browseWindow, setBrowseWindowState] = useState<{
    previousCursor: string | null;
    nextCursor: string | null;
    startIndex: number;
    anchorItemId: string | null;
  } | null>(null);
  const browseWindowRef = useRef<{
    previousCursor: string | null;
    nextCursor: string | null;
    startIndex: number;
    anchorItemId: string | null;
  } | null>(null);
  const publishBrowseWindow = useCallback(
    (
      next: {
        previousCursor: string | null;
        nextCursor: string | null;
        startIndex: number;
        anchorItemId: string | null;
      } | null,
    ) => {
      browseWindowRef.current = next;
      setBrowseWindowState(next);
    },
    [],
  );
  const browseWindowOp = useRef(0);

  const rootsRef = useRef<RootSummary[]>([]);
  const rootRef = useRef<RootSummary | null>(null);
  const selectedRef = useRef("");
  const folderPagesRef = useRef<Record<string, FolderPage>>({});
  const folderLoading = useRef(new Set<string>());
  const folderEpoch = useRef(0);
  const restoreAbort = useRef<AbortController | null>(null);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadTicket = useRef(0);
  const navigation = useRef<{ sourceId: string; ticket: number } | null>(null);
  const navigationOwner = useRef<{ sourceId: string; ticket: number } | null>(
    null,
  );
  const navigationTicket = useRef(0);
  const selectionTicket = useRef(0);
  /**
   * The ticket of the folder selection that is still reading, if any. Until it
   * settles, `selectedRef` still names the previous folder, so a terminal
   * refresh must not treat that folder as the visible one.
   */
  const pendingSelection = useRef<number | null>(null);
  /**
   * Sources whose import-completion refresh is waiting for the folder
   * selection that owns the visible grid to settle. This is a queue, not a
   * per-race escape hatch: every deferral ends in exactly one refresh of
   * whatever folder is active when the selection releases ownership.
   */
  const deferredRefresh = useRef(new Set<string>());
  /**
   * Bumped when a completion is retained after the operation owning the grid
   * has already settled. Such an entry has no owner left to flush it, so it
   * drains on the commit this signal causes.
   */
  const [refreshDrain, setRefreshDrain] = useState(0);
  const switchTicket = useRef(0);
  /** Monotonic folder-operation id; the banner is owned by the newest one. */
  const folderOp = useRef(0);
  const bannerOp = useRef(0);
  const alive = useRef(true);
  useEffect(
    () => () => {
      alive.current = false;
      restoreAbort.current?.abort();
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const previewCache = useMemo(
    () => new PreviewCache((itemId) => bridge.readPreview(itemId)),
    [bridge],
  );
  useEffect(() => () => previewCache.dispose(), [previewCache]);

  const notify = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 4000);
  }, []);

  const adoptRoots = useCallback((next: RootSummary[]) => {
    setRoots(next);
    rootsRef.current = next;
  }, []);

  const publishPages = useCallback((next: Record<string, FolderPage>) => {
    folderPagesRef.current = next;
    setFolderPages(next);
  }, []);

  /**
   * Shows a recovery banner and records its owner in the same step, so a
   * background refresh can tell its own banner from a folder operation's
   * recovery without guessing from state that has not committed yet.
   */
  const publishRecovery = useCallback(
    (
      next:
        | CatalogRecovery
        | null
        | ((shown: CatalogRecovery | null) => CatalogRecovery | null),
    ) => {
      const value =
        typeof next === "function" ? next(recoveryRef.current) : next;
      recoveryRef.current = value;
      setRecoveryState(value);
    },
    [],
  );

  const publishSearch = useCallback(
    (
      next:
        | CatalogSearchState
        | ((previous: CatalogSearchState) => CatalogSearchState),
    ) => {
      const value =
        typeof next === "function" ? next(searchStateRef.current) : next;
      searchStateRef.current = value;
      setSearchState(value);
    },
    [],
  );

  const publishReveal = useCallback(
    (
      next:
        | RevealState
        | null
        | ((shown: RevealState | null) => RevealState | null),
    ) => {
      const value = typeof next === "function" ? next(revealRef.current) : next;
      revealRef.current = value;
      setRevealState(value);
    },
    [],
  );

  const publishSearchReturn = useCallback((point: SearchReturnPoint | null) => {
    searchReturnRef.current = point;
    setSearchReturnState(point);
  }, []);

  const invalidateSearchRequests = useCallback(() => {
    searchLoadSeq.current += 1;
    searchPageSeq.current += 1;
    searchPageInFlight.current = false;
  }, []);

  const setSearch = useCallback(
    (value: string) => {
      if (searchInputRef.current === value) return;
      searchInputRef.current = value;
      searchInputToken.current += 1;
      invalidateSearchRequests();
      setSearchInputState(value);
      if (searchReturnRef.current) publishSearchReturn(null);
      if (searchStateRef.current.restoring) {
        restoringToken.current += 1;
        restoreBudgetRef.current = null;
        publishSearch((previous) => ({ ...previous, restoring: null }));
      }
      if (!value.trim()) {
        appliedSearchRawRef.current = "";
        setAppliedSearchRaw("");
        publishSearch((previous) => emptySearch(previous));
        return;
      }
      if (searchStateRef.current.feedback) {
        publishSearch((previous) => ({ ...previous, feedback: "" }));
      }
    },
    [invalidateSearchRequests, publishSearch, publishSearchReturn],
  );

  // Debounce non-empty query edits; clearing takes effect immediately above.
  useEffect(() => {
    const raw = searchInput;
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed === appliedSearchRawRef.current.trim()) {
      if (
        appliedSearchRawRef.current &&
        searchStateRef.current.status === "loading"
      ) {
        setSearchReloadKey((key) => key + 1);
      }
      return;
    }
    const timer = setTimeout(() => {
      appliedSearchRawRef.current = raw;
      setAppliedSearchRaw(raw);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const failSearchLoad = useCallback(
    (caught: unknown, request: SearchApplied) => {
      const code =
        caught instanceof CatalogError ? caught.code : "BRIDGE_ERROR";
      const message = messageOf(caught);
      if (
        code === "INVALID_REQUEST" &&
        searchSnapshotRef.current &&
        searchSnapshotRef.current.folderId === request.folderId &&
        selectedRef.current === request.folderId
      ) {
        const snapshot = searchSnapshotRef.current.state;
        publishSearch((previous) => ({
          ...snapshot,
          restoring: previous.restoring,
          focusItemId: previous.focusItemId,
          focusSearchRequest: previous.focusSearchRequest,
          queryError: message,
          queryErrorCode: code,
          feedback: "",
        }));
        return;
      }
      publishSearch((previous) => ({
        ...emptySearch(previous),
        status: "error",
        error: message,
        errorCode: code,
        applied: request,
        restoring: previous.restoring,
        focusSearchRequest: previous.focusSearchRequest,
      }));
    },
    [publishSearch],
  );

  const finishSearchRestore = useCallback(
    (message: string, reloadPageOne = false) => {
      if (!searchStateRef.current.restoring) return;
      restoreBudgetRef.current = null;
      publishSearchReturn(null);
      if (reloadPageOne) {
        staleReloadRef.current = true;
      }
      publishSearch((shown) =>
        shown.restoring
          ? {
              ...emptySearch(shown),
              status: reloadPageOne ? "loading" : shown.status,
              applied: shown.applied,
              restoring: null,
              focusItemId: null,
              focusSearchRequest: shown.focusSearchRequest + 1,
              feedback: message,
              stalePaused: reloadPageOne,
            }
          : shown,
      );
      notify(message);
      if (reloadPageOne) setSearchReloadKey((key) => key + 1);
    },
    [notify, publishSearch, publishSearchReturn],
  );

  // First page for the applied query and selected subtree. A new query or scope
  // invalidates any earlier request before this effect starts.
  useEffect(() => {
    if (!enabled) return;
    if (!appliedSearchRaw.trim()) return;
    if (!selected) return;
    if (!rootRef.current) return;
    const restoring = searchStateRef.current.restoring;
    if (restoring && selected !== restoring.folderId) return;
    const request: SearchApplied = {
      ...parseSearchQuery(appliedSearchRaw),
      folderId: selected,
    };
    const restoringActive = Boolean(
      restoring &&
      restoring.folderId === request.folderId &&
      restoring.query.trim() === request.raw,
    );
    const seq = ++searchLoadSeq.current;
    searchPageSeq.current += 1;
    searchPageInFlight.current = false;
    const inputToken = searchInputToken.current;
    const previous = searchStateRef.current;
    searchSnapshotRef.current =
      previous.status === "ready" &&
      previous.applied?.folderId === request.folderId
        ? { state: previous, folderId: request.folderId }
        : null;
    const stalePaused = staleReloadRef.current;
    staleReloadRef.current = false;
    publishSearch((shown) => ({
      ...emptySearch(shown),
      status: "loading",
      applied: request,
      restoring: shown.restoring,
      focusSearchRequest: shown.focusSearchRequest,
      feedback: shown.feedback,
      stalePaused,
    }));
    void (async () => {
      try {
        if (restoringActive && restoring) {
          const located = await bridge.locateCatalogItem({
            folderId: request.folderId,
            mode: "search",
            filenameText: request.filenameText,
            folderPattern: request.folderPattern,
            itemId: restoring.itemId,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (
            !alive.current ||
            seq !== searchLoadSeq.current ||
            inputToken !== searchInputToken.current ||
            selectedRef.current !== request.folderId ||
            restoringToken.current !== restoring.token
          )
            return;
          searchSnapshotRef.current = null;
          restoreBudgetRef.current = null;
          publishSearchReturn(null);
          if (located.found) {
            publishSearch((shown) => ({
              ...shown,
              items: located.items.map(toMediaItem),
              trails: { ...located.folderTrails },
              total: located.totalItems,
              nextCursor: located.nextCursor,
              previousCursor: located.previousCursor,
              cursorKind: "locate",
              anchorItemId: restoring.itemId,
              windowStartIndex: located.startIndex,
              revision: located.revision,
              status: "ready",
              error: "",
              errorCode: "",
              pageStatus: "idle",
              pageError: "",
              applied: request,
              queryError: "",
              queryErrorCode: "",
              restoring: null,
              focusItemId: restoring.itemId,
            }));
            return;
          }
          // The target no longer belongs to this query/scope at the current
          // revision: load the refreshed first page and keep it visible.
          const first = await bridge.searchItems(
            request.folderId,
            {
              filenameText: request.filenameText,
              folderPattern: request.folderPattern,
            },
            null,
            SEARCH_PAGE_LIMIT,
          );
          if (
            !alive.current ||
            seq !== searchLoadSeq.current ||
            inputToken !== searchInputToken.current ||
            selectedRef.current !== request.folderId ||
            restoringToken.current !== restoring.token
          )
            return;
          const missingMessage =
            "This photo is no longer in the search results.";
          publishSearch((shown) => ({
            ...shown,
            items: first.items.map(toMediaItem),
            trails: { ...first.folderTrails },
            total: first.totalMatches ?? located.totalItems,
            nextCursor: first.nextCursor,
            previousCursor: null,
            cursorKind: "search",
            anchorItemId: null,
            windowStartIndex: 0,
            revision: first.revision,
            status: "ready",
            error: "",
            errorCode: "",
            pageStatus: "idle",
            pageError: "",
            applied: request,
            queryError: "",
            queryErrorCode: "",
            restoring: null,
            focusItemId: null,
            focusSearchRequest: shown.focusSearchRequest + 1,
            feedback: missingMessage,
          }));
          notify(missingMessage);
          return;
        }
        const page = await bridge.searchItems(
          request.folderId,
          {
            filenameText: request.filenameText,
            folderPattern: request.folderPattern,
          },
          null,
          SEARCH_PAGE_LIMIT,
        );
        if (
          !alive.current ||
          seq !== searchLoadSeq.current ||
          inputToken !== searchInputToken.current ||
          selectedRef.current !== request.folderId
        )
          return;
        publishSearch((shown) => ({
          ...shown,
          items: page.items.map(toMediaItem),
          trails: { ...page.folderTrails },
          total: page.totalMatches ?? 0,
          nextCursor: page.nextCursor,
          previousCursor: null,
          cursorKind: "search",
          anchorItemId: null,
          windowStartIndex: 0,
          revision: page.revision,
          status: "ready",
          error: "",
          errorCode: "",
          pageStatus: "idle",
          pageError: "",
          pageDirection: "next",
          applied: request,
          queryError: "",
          queryErrorCode: "",
        }));
        searchSnapshotRef.current = null;
      } catch (caught) {
        if (
          !alive.current ||
          seq !== searchLoadSeq.current ||
          inputToken !== searchInputToken.current ||
          selectedRef.current !== request.folderId
        )
          return;
        failSearchLoad(caught, request);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing notification and search-return captures; review effect scheduling when changing session recovery.
  }, [
    appliedSearchRaw,
    bridge,
    enabled,
    failSearchLoad,
    finishSearchRestore,
    publishSearch,
    searchReloadKey,
    selected,
  ]);

  const loadSearchWindow = useCallback(
    async (direction: SearchPageDirection, force = false) => {
      const current = searchStateRef.current;
      const cursor =
        direction === "previous" ? current.previousCursor : current.nextCursor;
      if (!current.applied || !cursor) return;
      if (!force && current.pageStatus !== "idle") return;
      if (searchPageInFlight.current) return;
      const kind = current.cursorKind ?? "search";
      const applied = current.applied;
      const loadSeq = searchLoadSeq.current;
      const inputToken = searchInputToken.current;
      const seq = ++searchPageSeq.current;
      searchPageInFlight.current = true;
      publishSearch((shown) => ({
        ...shown,
        pageStatus: "loading",
        pageError: "",
        pageDirection: direction,
      }));
      let stale = false;
      try {
        if (kind === "locate") {
          const located = await bridge.locateCatalogItem({
            folderId: applied.folderId,
            mode: "search",
            filenameText: applied.filenameText,
            folderPattern: applied.folderPattern,
            cursor,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (
            !alive.current ||
            seq !== searchPageSeq.current ||
            loadSeq !== searchLoadSeq.current ||
            inputToken !== searchInputToken.current ||
            selectedRef.current !== applied.folderId
          )
            return;
          if (
            !located.found ||
            (searchStateRef.current.revision !== null &&
              located.revision !== searchStateRef.current.revision)
          ) {
            stale = true;
          } else {
            publishSearch((shown) => ({
              ...shown,
              items: located.items.map(toMediaItem),
              trails: { ...located.folderTrails },
              total: located.totalItems,
              nextCursor: located.nextCursor,
              previousCursor: located.previousCursor,
              cursorKind: "locate",
              anchorItemId: shown.anchorItemId,
              windowStartIndex: located.startIndex,
              revision: located.revision,
              pageStatus: "idle",
              pageError: "",
              stalePaused: false,
            }));
          }
        } else {
          const page = await bridge.searchItems(
            applied.folderId,
            {
              filenameText: applied.filenameText,
              folderPattern: applied.folderPattern,
            },
            cursor,
            SEARCH_PAGE_LIMIT,
          );
          if (
            !alive.current ||
            seq !== searchPageSeq.current ||
            loadSeq !== searchLoadSeq.current ||
            inputToken !== searchInputToken.current ||
            selectedRef.current !== applied.folderId
          )
            return;
          if (
            searchStateRef.current.revision !== null &&
            page.revision !== searchStateRef.current.revision
          ) {
            stale = true;
          } else {
            publishSearch((shown) => {
              const seen = new Set(shown.items.map((entry) => entry.id));
              const nextItems = [...shown.items];
              for (const row of page.items) {
                if (seen.has(row.id)) continue;
                seen.add(row.id);
                nextItems.push(toMediaItem(row));
              }
              return {
                ...shown,
                items: nextItems,
                trails: { ...shown.trails, ...page.folderTrails },
                nextCursor: page.nextCursor,
                pageStatus: "idle",
                pageError: "",
                stalePaused: false,
              };
            });
          }
        }
      } catch (caught) {
        if (
          !alive.current ||
          seq !== searchPageSeq.current ||
          loadSeq !== searchLoadSeq.current ||
          inputToken !== searchInputToken.current ||
          selectedRef.current !== applied.folderId
        )
          return;
        if (caught instanceof CatalogError && caught.code === "STALE_CURSOR") {
          stale = true;
        } else {
          publishSearch((shown) => ({
            ...shown,
            pageStatus: "error",
            pageError: messageOf(caught),
          }));
          return;
        }
      } finally {
        if (seq === searchPageSeq.current) {
          searchPageInFlight.current = false;
        }
      }
      if (!stale) return;
      const anchorId = current.anchorItemId;
      if (kind === "locate" && anchorId) {
        // Retain the original item anchor across a stale adjacent window:
        // re-locate just that ID once at the current revision, then keep its
        // adjacent windows. Only an absent ID falls back to refreshed page one
        // with missing-item feedback.
        searchPageInFlight.current = true;
        const contextLive = () =>
          alive.current &&
          seq === searchPageSeq.current &&
          loadSeq === searchLoadSeq.current &&
          inputToken === searchInputToken.current &&
          selectedRef.current === applied.folderId;
        try {
          const relocated = await bridge.locateCatalogItem({
            folderId: applied.folderId,
            mode: "search",
            filenameText: applied.filenameText,
            folderPattern: applied.folderPattern,
            itemId: anchorId,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (!contextLive()) return;
          if (relocated.found) {
            publishSearch((shown) => ({
              ...shown,
              items: relocated.items.map(toMediaItem),
              trails: { ...relocated.folderTrails },
              total: relocated.totalItems,
              nextCursor: relocated.nextCursor,
              previousCursor: relocated.previousCursor,
              cursorKind: "locate",
              anchorItemId: anchorId,
              windowStartIndex: relocated.startIndex,
              revision: relocated.revision,
              status: "ready",
              pageStatus: "idle",
              pageError: "",
              stalePaused: false,
              feedback: "",
              focusItemId: anchorId,
            }));
            return;
          }
          const first = await bridge.searchItems(
            applied.folderId,
            {
              filenameText: applied.filenameText,
              folderPattern: applied.folderPattern,
            },
            null,
            SEARCH_PAGE_LIMIT,
          );
          if (!contextLive()) return;
          const missingMessage =
            "This photo is no longer in the search results.";
          publishSearch((shown) => ({
            ...emptySearch(shown),
            items: first.items.map(toMediaItem),
            trails: { ...first.folderTrails },
            total: first.totalMatches ?? relocated.totalItems,
            nextCursor: first.nextCursor,
            previousCursor: null,
            cursorKind: "search",
            anchorItemId: null,
            windowStartIndex: 0,
            revision: first.revision,
            status: "ready",
            error: "",
            errorCode: "",
            pageStatus: "idle",
            pageError: "",
            pageDirection: "next",
            applied,
            queryError: "",
            queryErrorCode: "",
            focusItemId: null,
            focusSearchRequest: shown.focusSearchRequest + 1,
            feedback: missingMessage,
          }));
          notify(missingMessage);
          return;
        } catch (caught) {
          if (!contextLive()) return;
          publishSearch((shown) => ({
            ...shown,
            pageStatus: "error",
            pageError: messageOf(caught),
          }));
          return;
        } finally {
          if (seq === searchPageSeq.current) {
            searchPageInFlight.current = false;
          }
        }
      }
      // A stale non-anchored cursor is never retried. Discard the mixed-revision
      // window and reload page one at the current revision; auto-paging pauses
      // until the user asks for another page.
      searchPageInFlight.current = false;
      searchPageSeq.current += 1;
      staleReloadRef.current = true;
      const refreshedMessage = "Library changed. Results refreshed.";
      publishSearch((shown) => ({
        ...emptySearch(shown),
        status: "loading",
        applied: shown.applied,
        restoring: shown.restoring,
        focusSearchRequest: shown.focusSearchRequest,
        feedback: refreshedMessage,
        stalePaused: true,
      }));
      notify(refreshedMessage);
      setSearchReloadKey((key) => key + 1);
    },
    [bridge, notify, publishSearch],
  );

  const loadMoreSearch = useCallback(
    (force = false) => loadSearchWindow("next", force),
    [loadSearchWindow],
  );

  const loadPreviousSearch = useCallback(
    () => loadSearchWindow("previous", false),
    [loadSearchWindow],
  );

  const retrySearch = useCallback(() => {
    searchSnapshotRef.current = null;
    staleReloadRef.current = false;
    const restoring = searchStateRef.current.restoring;
    if (restoring) {
      restoreBudgetRef.current = {
        token: restoring.token,
        pagesUsed: 0,
        staleRecoveries: 0,
      };
    }
    publishSearch((previous) => ({
      ...emptySearch(previous),
      status: "loading",
      applied: previous.applied,
      restoring: previous.restoring,
      focusSearchRequest: previous.focusSearchRequest,
    }));
    setSearchReloadKey((key) => key + 1);
  }, [publishSearch]);

  const retrySearchPage = useCallback(() => {
    void loadSearchWindow(searchStateRef.current.pageDirection, true);
  }, [loadSearchWindow]);

  const acknowledgeSearchFocus = useCallback(
    (itemId: string) => {
      publishSearch((previous) =>
        previous.focusItemId === itemId
          ? { ...previous, focusItemId: null }
          : previous,
      );
    },
    [publishSearch],
  );

  const loadRoot = useCallback(
    async (summary: RootSummary) => {
      // Only the newest load may publish: a switch made while an earlier read
      // is in flight must not leave the previous library on screen. The epoch
      // also discards folder pages requested for the previous root.
      const ticket = ++loadTicket.current;
      const epoch = ++folderEpoch.current;
      folderLoading.current.clear();
      // A switch owns navigation from the moment it is claimed. An older load
      // may finish its reads, but only the owning ticket may publish.
      const owner = navigationOwner.current;
      if (owner && owner.sourceId !== summary.sourceId) return;
      const ownerTicket = owner ? owner.ticket : ++navigationTicket.current;
      if (!owner) {
        navigationOwner.current = {
          sourceId: summary.sourceId,
          ticket: ownerTicket,
        };
      }
      navigation.current = { sourceId: summary.sourceId, ticket };
      restoreAbort.current?.abort();
      const controller = new AbortController();
      restoreAbort.current = controller;
      // A new root invalidates any banner a folder read from the previous
      // library could still raise.
      bannerOp.current = ++folderOp.current;
      publishRecovery(null);
      setPhase("loading");
      setError("");
      try {
        const foldersPage = await bridge.listFolders(summary.sourceId);
        const saved = readRememberedFolder();
        if (!saved && hasRememberedFolder()) {
          // Malformed or over-deep preference: discard, never guess.
          clearRememberedFolder();
        }
        const restored = await restoreFolderPages(
          bridge,
          summary.sourceId,
          summary.rootFolderId,
          foldersPage,
          saved,
          controller.signal,
        );
        const itemsPage = await bridge.listItems(restored.folderId);
        if (
          ticket !== loadTicket.current ||
          epoch !== folderEpoch.current ||
          controller.signal.aborted ||
          navigationOwner.current?.ticket !== ownerTicket ||
          !alive.current
        )
          return;
        if (
          saved &&
          saved.folderId !== summary.rootFolderId &&
          restored.outcome === "missing"
        ) {
          // Conclusively gone or for another library: discard the preference.
          clearRememberedFolder();
        }
        setRoot(summary);
        rootRef.current = summary;
        setSelected(restored.folderId);
        selectedRef.current = restored.folderId;
        setTotalItems(itemsPage.totalItems);
        browseNextCursorRef.current = itemsPage.nextCursor;
        browseRevision.current = itemsPage.revision;
        browseGeneration.current += 1;
        publishPages(restored.pages);
        setLibrary({
          folders: libraryFolders(rootsRef.current, restored.pages),
          items: itemsPage.items.map(toMediaItem),
        });
        rememberSourceId(summary.sourceId);
        setPhase(summary.itemCount === 0 ? "empty" : "ready");
        if (navigation.current?.ticket === ticket) navigation.current = null;
        if (navigationOwner.current?.ticket === ownerTicket) {
          navigationOwner.current = null;
        }
      } catch (caught) {
        // A rejected read for a superseded load must not publish an error.
        if (navigationOwner.current?.ticket !== ownerTicket) return;
        if (navigation.current?.ticket === ticket) navigation.current = null;
        navigationOwner.current = null;
        if (ticket !== loadTicket.current || !alive.current) return;
        setError(messageOf(caught));
        setPhase("error");
      }
    },
    [bridge, publishPages, publishRecovery],
  );

  /**
   * One bounded child page for a folder, loaded when the tree expands it or
   * when more are requested. Stale answers (another root, another epoch) are
   * dropped rather than mixed into the visible tree.
   */
  const ensureChildren = useCallback(
    async (folderId: string, more = false) => {
      const current = rootRef.current;
      if (!current) return;
      if (folderLoading.current.has(folderId)) return;
      const page = folderPagesRef.current[folderId];
      if (!more && page) return;
      if (more && !page?.nextCursor) return;
      const epoch = folderEpoch.current;
      // This read may answer after the user has moved to another folder, so
      // it can only report a banner while no newer operation owns it.
      const op = ++folderOp.current;
      folderLoading.current.add(folderId);
      try {
        const result = await bridge.listFolders(
          current.sourceId,
          folderId,
          more ? (page?.nextCursor ?? null) : null,
        );
        if (
          !alive.current ||
          epoch !== folderEpoch.current ||
          rootRef.current?.sourceId !== current.sourceId
        )
          return;
        const previous = folderPagesRef.current[folderId];
        const next = {
          ...folderPagesRef.current,
          [folderId]: {
            folders: more
              ? [...(previous?.folders ?? []), ...result.folders]
              : result.folders,
            nextCursor: result.nextCursor,
          },
        };
        publishPages(next);
        setLibrary((library) => ({
          ...library,
          folders: libraryFolders(rootsRef.current, next),
        }));
        // Only the same read of the same folder may dismiss its banner: a
        // child page that settles must not erase an item-page failure for the
        // same folder, nor one raised by a newer operation.
        publishRecovery((shown) => {
          if (!shown || shown.kind !== "folder") return shown;
          if (shown.folderId !== folderId) return shown;
          if (shown.read !== "children" || Boolean(shown.more) !== more)
            return shown;
          if (shown.op !== undefined && shown.op > op) return shown;
          return null;
        });
      } catch (caught) {
        if (
          alive.current &&
          epoch === folderEpoch.current &&
          op >= bannerOp.current
        ) {
          bannerOp.current = op;
          publishRecovery({
            kind: "folder",
            folderId,
            more,
            read: "children",
            sourceId: current.sourceId,
            message: messageOf(caught),
            op,
          });
        }
      } finally {
        folderLoading.current.delete(folderId);
      }
    },
    [bridge, publishPages, publishRecovery],
  );

  const expandFolder = useCallback(
    (folderId: string) => ensureChildren(folderId),
    [ensureChildren],
  );
  const loadMoreFolders = useCallback(
    (folderId: string) => ensureChildren(folderId, true),
    [ensureChildren],
  );
  const folderCursors = useMemo(() => {
    const cursors: Record<string, string> = {};
    for (const [folderId, page] of Object.entries(folderPages)) {
      if (page.nextCursor) cursors[folderId] = page.nextCursor;
    }
    return cursors;
  }, [folderPages]);

  const applyStatus = useCallback(
    (status: CatalogStatusPayload) => {
      adoptRoots(status.roots);
      setFileActions(status.capabilities.fileActions);
      setCanRebuildStore(status.capabilities.rebuildAllowed === true);
    },
    [adoptRoots],
  );

  const bootstrap = useCallback(async () => {
    if (!enabled) return;
    setPhase("loading");
    setError("");
    try {
      // Listeners exist before the first command, so no frame can be lost.
      await bridge.ready();
      const status: CatalogStatusPayload = await bridge.catalogStatus();
      if (!alive.current) return;
      applyStatus(status);
      if (status.status === "recoveryRequired") {
        setPhase("recoveryRequired");
        setError(
          status.store.detail ??
            "The library store is damaged. Keep a copy and start a new library.",
        );
        return;
      }
      if (status.status === "unavailable") {
        setPhase("unavailable");
        setError(
          status.store.detail ??
            "The library store cannot be opened. Try again.",
        );
        return;
      }
      const stored = readRememberedSourceId();
      const chosen = chooseStartupRoot(status.roots, stored);
      if (!chosen) {
        setRoot(null);
        rootRef.current = null;
        setLibrary(EMPTY);
        browseNextCursorRef.current = null;
        setPhase("empty");
        return;
      }
      // A stale id never wins: it is cleared and the first root is shown.
      if (stored && stored !== chosen.sourceId) clearRememberedSourceId();
      await loadRoot(chosen);
    } catch (caught) {
      if (!alive.current) return;
      setError(messageOf(caught));
      setPhase("error");
    }
  }, [applyStatus, bridge, enabled, loadRoot]);

  useEffect(() => {
    void bootstrap();
  }, [bootstrap]);

  /**
   * Re-read the catalog after a terminal message; no counter arithmetic.
   *
   * Coordination rule: a refresh never reads while a folder selection is
   * settling. It queues the source instead, and the selection that owns the
   * grid flushes the queue once it settles, so the completion is still
   * reflected — in the folder that is active by then — instead of being lost
   * or aimed at the folder the user is leaving. A refresh is background
   * maintenance: it may dismiss or replace its own banner, never a folder
   * read's recovery.
   */
  const refreshAfterTerminal = useCallback(
    async (sourceId: string) => {
      if (!alive.current) return;
      if (pendingSelection.current !== null) {
        deferredRefresh.current.add(sourceId);
        return;
      }
      // The selection generation this refresh was started for. A folder
      // switch made while the reads are in flight owns the visible grid, its
      // counts and its recovery, so this refresh must neither publish nor
      // claim a banner afterwards.
      const selection = selectionTicket.current;
      /**
       * The completion still applies to this library, but a newer same-source
       * operation owns the visible grid. Retain the intent and re-run it for
       * the folder that is active once that operation settles, instead of
       * dropping the rows and counts the import just committed. A library that
       * is no longer on screen makes the completion genuinely obsolete.
       */
      const retainAcrossHandoff = () => {
        if (rootRef.current?.sourceId !== sourceId) return false;
        deferredRefresh.current.add(sourceId);
        // A selection that is still reading flushes the queue when it settles.
        // Anything else has already settled, so schedule the drain.
        if (pendingSelection.current === null) {
          setRefreshDrain((count) => count + 1);
        }
        return true;
      };
      const jobId = bridge.registry.jobForSource(sourceId)?.jobId;
      try {
        const status = await bridge.catalogStatus();
        if (!alive.current) return;
        // A successor job owns the source now; this refresh is stale.
        if (jobId && bridge.registry.jobForSource(sourceId)?.jobId !== jobId) {
          return;
        }
        applyStatus(status);
        const fresh = status.roots.find((entry) => entry.sourceId === sourceId);
        if (!fresh) return;
        const interrupted = scanStatusOf(fresh);
        if (interrupted) {
          setScans((previous) => {
            const current = previous[sourceId];
            // A terminal message is authoritative: a stale `interrupted` row
            // must never overwrite what the job already reported.
            if (
              current &&
              ["completed", "partial", "cancelled", "failed"].includes(
                current.state,
              )
            )
              return previous;
            return { ...previous, [sourceId]: interrupted };
          });
        }
        // A terminal for a library that is not on screen updates only that
        // library's record; the visible grid, title and counts do not change.
        if (rootRef.current?.sourceId !== sourceId) return;
        // A folder switch that is still reading owns the visible grid, and
        // `selectedRef` still names the folder it is leaving. The selection
        // that claimed the grid was not visible when this refresh started, so
        // the ticket comparison below cannot see it: queue the refresh behind
        // it rather than reading rows the user is not looking at.
        if (pendingSelection.current !== null) {
          deferredRefresh.current.add(sourceId);
          return;
        }
        // A root/folder load owns the visible state right now; advancing the
        if (navigation.current) return;
        // A folder switch since this refresh started also owns the visible
        // state, even though it does not advance the load ticket. It stayed in
        // this library, so the completion is still owed to the folder that is
        // active now: retain it rather than reading rows for a folder the user
        // has left.
        if (selection !== selectionTicket.current) {
          retainAcrossHandoff();
          return;
        }
        const ticket = ++loadTicket.current;
        const epoch = ++folderEpoch.current;
        folderLoading.current.clear();
        const folder = selectedRef.current || fresh.rootFolderId;
        const anchored = browseWindowRef.current?.anchorItemId ?? null;
        const anchoredWindowOp = browseWindowOp.current;
        const searchVisible = Boolean(
          searchStateRef.current.applied || searchInputRef.current.trim(),
        );
        // Keep the restored/expanded ancestor chain visible after an import;
        // the branch walk follows cursors only where the chain needs it.
        const ancestors =
          folderAncestors(folderPagesRef.current, fresh.rootFolderId, folder) ??
          [];
        const rootPage = await bridge.listFolders(fresh.sourceId);
        let itemsPage: ListItemsPayload;
        let locatedWindow: LocateCatalogItemPayload | null = null;
        let anchorMissing = false;
        if (anchored) {
          const located = await bridge.locateCatalogItem({
            folderId: folder,
            mode: "browse",
            itemId: anchored,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (located.found) {
            locatedWindow = located;
            itemsPage = {
              items: located.items,
              nextCursor: located.nextCursor,
              totalItems: located.totalItems,
              revision: located.revision,
            };
          } else {
            anchorMissing = true;
            itemsPage = await bridge.listItems(folder);
          }
        } else {
          itemsPage = await bridge.listItems(folder);
        }
        const basePages: Record<string, FolderPage> = {
          [fresh.rootFolderId]: {
            folders: rootPage.folders,
            nextCursor: rootPage.nextCursor,
          },
        };
        const walked =
          folder === fresh.rootFolderId
            ? null
            : await walkRestoredBranch(
                bridge,
                fresh.sourceId,
                fresh.rootFolderId,
                rootPage,
                [...ancestors, folder],
              );
        const pages = walked?.outcome === "restored" ? walked.pages : basePages;
        if (
          ticket !== loadTicket.current ||
          epoch !== folderEpoch.current ||
          !alive.current ||
          (jobId && bridge.registry.jobForSource(sourceId)?.jobId !== jobId)
        )
          return;
        // These rows were read for a folder that a newer same-source selection
        // has since replaced. Publishing them would put them under the wrong
        // scope, so retain the completion for the folder now on screen.
        if (selection !== selectionTicket.current) {
          retainAcrossHandoff();
          return;
        }
        if (anchored && anchoredWindowOp !== browseWindowOp.current) {
          // A new adjacent-window action owns the browse controls now; it
          // resolves revision staleness itself instead of republishing a
          // second stale refresh response.
          return;
        }
        setRoot(fresh);
        rootRef.current = fresh;
        publishPages(pages);
        setLibrary({
          folders: libraryFolders(rootsRef.current, pages),
          items: itemsPage.items.map(toMediaItem),
        });
        setTotalItems(itemsPage.totalItems);
        browseNextCursorRef.current = itemsPage.nextCursor;
        browseRevision.current = itemsPage.revision;
        browseGeneration.current += 1;
        const generation = browseGeneration.current;
        // Rows and adjacent controls are replaced together on refresh, so no
        // control can submit a cursor from the superseded window.
        publishBrowseWindow(
          locatedWindow
            ? {
                previousCursor: locatedWindow.previousCursor,
                nextCursor: locatedWindow.nextCursor,
                startIndex: locatedWindow.startIndex,
                anchorItemId: anchored,
              }
            : null,
        );
        if (anchored) {
          if (locatedWindow && !searchVisible) {
            if (locatedWindow.items.some((entry) => entry.id === anchored)) {
              publishReveal({
                targetId: anchored,
                folderId: folder,
                token: revealToken.current,
                status: "focus",
              });
            }
          } else if (anchorMissing && !searchVisible) {
            publishReveal({
              targetId: anchored,
              folderId: folder,
              token: revealToken.current,
              status: "missing",
              message: "That photo is no longer in this folder.",
            });
          }
        }
        // A refresh that replaces the grid also cancels any in-flight browse
        // continuation; a reveal owned by this folder resumes from refreshed
        // page one at the new revision instead of appending old rows.
        const activeReveal = revealRef.current;
        if (
          !anchored &&
          activeReveal &&
          activeReveal.status === "loading" &&
          activeReveal.folderId === folder &&
          activeReveal.token === revealToken.current
        ) {
          const revealBudget = revealBudgetRef.current;
          if (
            itemsPage.items.some((entry) => entry.id === activeReveal.targetId)
          ) {
            publishReveal({ ...activeReveal, status: "focus" });
          } else if (!itemsPage.nextCursor) {
            publishReveal({
              ...activeReveal,
              status: "missing",
              message: "That photo is no longer in this folder.",
            });
          } else if (
            !revealBudget ||
            revealBudget.token !== activeReveal.token ||
            revealBudget.pagesUsed >= REVEAL_PAGE_BUDGET
          ) {
            publishReveal({
              ...activeReveal,
              status: "budget",
              message: `Stopped after checking ${REVEAL_PAGE_BUDGET} pages. The photo may be later in this folder.`,
            });
          } else {
            revealBudget.pagesUsed += 1;
            void continueRevealRef.current?.(
              {
                targetId: activeReveal.targetId,
                folderId: activeReveal.folderId,
                token: activeReveal.token,
              },
              itemsPage.nextCursor,
              selectionTicket.current,
              fresh.sourceId,
              itemsPage.revision,
              generation,
              revealBudget,
            );
          }
        }
        // The phase was decided when the folder was loaded (before its first
        // import, when it was still empty). The terminal refresh is the first
        // point where the persisted counts are authoritative, so it must also
        // leave an empty phase behind; otherwise the grid stays suppressed
        // while the toolbar/status report the committed rows.
        setPhase(fresh.itemCount === 0 ? "empty" : "ready");
        // A completed refresh dismisses its own banner only; a folder read
        // that failed while this ran keeps its own recovery.
        bannerOp.current = ++folderOp.current;
        publishRecovery((shown) => (shown?.kind === "refresh" ? null : shown));
      } catch (caught) {
        if (!alive.current) return;
        // A rejected refresh for a superseded job must not publish recovery.
        if (jobId && bridge.registry.jobForSource(sourceId)?.jobId !== jobId) {
          return;
        }
        if (rootRef.current?.sourceId !== sourceId) return;
        // A selection claimed the grid while the status was reading: retry it
        // from the queue once that selection settles.
        if (pendingSelection.current !== null) {
          deferredRefresh.current.add(sourceId);
          return;
        }
        // A switch made while the refresh was reading keeps its own banner, but
        // the completion it interrupted is still owed to this library: retain
        // it so the failure is surfaced for the folder that is active now.
        if (selection !== selectionTicket.current) {
          retainAcrossHandoff();
          return;
        }
        // The banner belongs to whoever raised it: a folder read's recovery
        // offers Retry for that folder and outranks a background retry.
        const shown = recoveryRef.current;
        if (shown && shown.kind !== "refresh") return;
        bannerOp.current = ++folderOp.current;
        publishRecovery({
          kind: "refresh",
          sourceId,
          message:
            caught instanceof Error && caught.message
              ? caught.message
              : "The import finished, but this library could not be refreshed. Try again.",
          op: bannerOp.current,
        });
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing browse-window and reveal captures; review callback identity when changing navigation.
    [applyStatus, bridge, publishPages, publishRecovery],
  );

  /**
   * Runs the refreshes that waited behind a folder selection, once, for the
   * folder that is active now. Called when the owning selection settles.
   */
  const flushDeferredRefresh = useCallback(() => {
    if (!alive.current || pendingSelection.current !== null) return;
    if (deferredRefresh.current.size === 0) return;
    const sources = [...deferredRefresh.current];
    deferredRefresh.current.clear();
    for (const sourceId of sources) void refreshAfterTerminal(sourceId);
  }, [refreshAfterTerminal]);

  /**
   * A completion retained after the operation owning the grid had already
   * settled has no owner left to flush it, so it drains on the commit that
   * retention scheduled. A selection still reading keeps its entry until it
   * settles and flushes the queue itself.
   */
  useEffect(() => {
    if (refreshDrain === 0) return;
    flushDeferredRefresh();
  }, [refreshDrain, flushDeferredRefresh]);

  useEffect(() => {
    if (!enabled) return;
    return bridge.registry.subscribe((job) => {
      // The registry owns job order: an older job for the same source must
      // never replace its successor's visible scan state.
      if (bridge.registry.jobForSource(job.sourceId)?.jobId !== job.jobId) {
        return;
      }
      if (job.terminal && pendingCancelJobRef.current === job.jobId) {
        pendingCancelJobRef.current = null;
        setPendingCancelJob(null);
      }
      setScans((previous) => {
        const prior = previous[job.sourceId];
        const outcome = job.outcome;
        const next: ScanStatus = {
          sourceId: job.sourceId,
          jobId: job.jobId,
          phase: job.latest?.phase ?? prior?.phase,
          // The terminal outcome is authoritative for counters; a started or
          // partially-progressed frame must not under-report committed work.
          itemsAdded:
            outcome?.itemsAdded ??
            job.latest?.itemsAdded ??
            prior?.itemsAdded ??
            0,
          itemsSeen:
            outcome?.itemsSeen ??
            job.latest?.itemsSeen ??
            prior?.itemsSeen ??
            0,
          state: outcome
            ? outcome.state
            : job.error
              ? "failed"
              : prior?.state === "cancelling"
                ? "cancelling"
                : "running",
          reason: outcome?.reason ?? job.error?.message,
          errorCode: outcome?.errorCode ?? job.error?.code,
          partialReasons: outcome?.partialReasons ?? prior?.partialReasons,
          unfinalized: job.error ? true : job.outcome ? false : undefined,
          unsupportedFiles:
            outcome?.diagnostics?.unsupportedFiles ?? prior?.unsupportedFiles,
        };
        return { ...previous, [job.sourceId]: next };
      });
      // A persisted terminal is re-read even for a hidden library so its
      // record stays current; the refresh itself never advances a pending
      // navigation's ticket.
      if (job.outcome) void refreshAfterTerminal(job.sourceId);
      const visible = rootRef.current?.sourceId === job.sourceId;
      if (!visible) return;
      // Scan failures live in the scan banner, tied to this job and source. A
      // folder read's Retry is the user's way back into that folder, so it
      // survives the completion: only the banners a terminal supersedes — the
      // scan's own — are dismissed here.
      if (job.terminal) {
        publishRecovery((shown) => (shown?.kind === "folder" ? shown : null));
      }
    });
  }, [bridge, enabled, publishRecovery, refreshAfterTerminal]);

  const startScan = useCallback(
    async (sourceId: string) => {
      // Starting an import deliberately dismisses any banner; older folder
      // reads that answer later are stale.
      bannerOp.current = ++folderOp.current;
      setError("");
      publishRecovery(null);
      try {
        // The registry is authoritative: it replays any frames that beat this
        // promise, including a terminal, so nothing is overwritten here.
        await bridge.scanSource(sourceId);
      } catch (caught) {
        if (!alive.current) return;
        if (rootRef.current?.sourceId === sourceId) {
          bannerOp.current = ++folderOp.current;
          publishRecovery({
            kind: "startup",
            sourceId,
            message: messageOf(caught),
            op: bannerOp.current,
          });
        }
      }
    },
    [bridge, publishRecovery],
  );

  const afterRegistration = useCallback(
    async (result: Extract<AddLibraryPayload, { status: "registered" }>) => {
      const status = await bridge.catalogStatus();
      if (!alive.current) return;
      applyStatus(status);
      const fresh = status.roots.find(
        (entry) => entry.sourceId === result.source.id,
      );
      if (!fresh) {
        setError("This library entry no longer exists.");
        return;
      }
      await loadRoot(fresh);
      // T04 scans explicitly after a new registration only. An idempotent
      // re-add or a confirmed replacement never starts an import.
      if (result.created) await startScan(fresh.sourceId);
    },
    [applyStatus, bridge, loadRoot, startScan],
  );

  const addFolder = useCallback(async () => {
    if (!enabled || busy) return;
    setBusy(true);
    setError("");
    setOverlap(null);
    try {
      const result = await bridge.addLibrary();
      if (result.status === "cancelled") {
        // A cancelled panel is not an error and changes nothing.
        notify("No folder added.");
        return;
      }
      await afterRegistration(result);
      notify(`${result.source.displayName} added.`);
    } catch (caught) {
      if (!alive.current) return;
      if (
        caught instanceof CatalogError &&
        caught.code === "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION" &&
        caught.replacementToken
      ) {
        setReplacement({
          token: caught.replacementToken,
          message: caught.message,
          displayName: caught.conflict?.displayName,
        });
      } else if (
        caught instanceof CatalogError &&
        caught.code === "SOURCE_OVERLAPS" &&
        caught.conflict
      ) {
        setOverlap(caught.conflict);
      } else if (
        caught instanceof CatalogError &&
        caught.code === "PICKER_BUSY"
      ) {
        notify(caught.message);
      } else {
        setError(messageOf(caught));
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [afterRegistration, bridge, busy, enabled, notify]);

  const confirmReplacement = useCallback(async () => {
    const prompt = replacement;
    if (!prompt) return;
    setReplacement(null);
    setBusy(true);
    try {
      const result = await bridge.addLibrary(prompt.token);
      if (result.status === "registered") await afterRegistration(result);
    } catch (caught) {
      if (!alive.current) return;
      if (
        caught instanceof CatalogError &&
        caught.code === "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION" &&
        caught.replacementToken
      ) {
        setReplacement({
          token: caught.replacementToken,
          message: caught.message,
          displayName: caught.conflict?.displayName,
        });
      } else {
        setError(messageOf(caught));
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [afterRegistration, bridge, replacement]);

  const dismissReplacement = useCallback(() => setReplacement(null), []);
  const dismissOverlap = useCallback(() => setOverlap(null), []);

  const cancelImport = useCallback(async () => {
    const current = rootRef.current;
    if (!current) return;
    const activeScan = scans[current.sourceId];
    if (activeScan && pendingCancelJobRef.current === activeScan.jobId) return;
    const jobId =
      scans[current.sourceId]?.jobId ??
      bridge.registry.jobForSource(current.sourceId)?.jobId;
    if (!jobId || scans[current.sourceId]?.state !== "running") return;
    const job = bridge.registry.job(jobId);
    const runId = job?.runId;
    pendingCancelJobRef.current = jobId;
    setPendingCancelJob(jobId);
    let keepPending = false;
    try {
      const result = await bridge.cancelScan(jobId);
      if (!alive.current) return;
      // A terminal that arrived while the reply was pending wins: never
      // overwrite it with a late "cancelling".
      if (bridge.registry.job(jobId)?.terminal) return;
      if (result.status === "cancelling") {
        setScans((previous) => {
          const prior = previous[current.sourceId];
          if (!prior || prior.jobId !== jobId || prior.state !== "running") {
            return previous;
          }
          return {
            ...previous,
            [current.sourceId]: { ...prior, state: "cancelling" },
          };
        });
      } else {
        // notRunning without a terminal frame: reconcile only the run this job
        // started, and never overwrite a terminal delivered meanwhile.
        await refreshAfterTerminal(current.sourceId);
        if (!alive.current) return;
        if (bridge.registry.job(jobId)?.terminal) return;
        const status = await bridge.catalogStatus();
        if (!alive.current) return;
        if (bridge.registry.job(jobId)?.terminal) return;
        applyStatus(status);
        const fresh = status.roots.find(
          (entry) => entry.sourceId === current.sourceId,
        );
        const persisted = fresh
          ? (fresh.lastScan?.state ?? fresh.scanState)
          : "";
        const terminalState = [
          "completed",
          "cancelled",
          "partial",
          "failed",
          "interrupted",
        ].includes(persisted)
          ? (persisted as ScanStatus["state"])
          : null;
        // The persisted summary names a scan run, not the job: only the run
        // this job started may stand in for its missing terminal.
        const matchesRun = Boolean(runId && fresh?.lastScan?.id === runId);
        const canReconcile = Boolean(terminalState && matchesRun && fresh);
        if (!canReconcile) keepPending = true;
        setScans((previous) => {
          const prior = previous[current.sourceId];
          if (!prior || prior.jobId !== jobId) return previous;
          if (canReconcile && fresh && terminalState) {
            return {
              ...previous,
              [current.sourceId]: {
                sourceId: current.sourceId,
                jobId,
                state: terminalState,
                itemsAdded: fresh.itemCount,
                itemsSeen: fresh.itemCount,
              },
            };
          }
          // Still nonterminal, or the run identity does not match: keep the
          // cancel pending so the user cannot cancel again by mistake.
          return {
            ...previous,
            [current.sourceId]: { ...prior, state: "cancelling" },
          };
        });
      }
    } catch (caught) {
      if (alive.current && rootRef.current?.sourceId === current.sourceId) {
        bannerOp.current = ++folderOp.current;
        publishRecovery({
          kind: "startup",
          sourceId: current.sourceId,
          message: messageOf(caught),
          op: bannerOp.current,
        });
      }
    } finally {
      if (!keepPending && pendingCancelJobRef.current === jobId) {
        pendingCancelJobRef.current = null;
        setPendingCancelJob(null);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing status capture; review callback identity when changing status updates.
  }, [bridge, publishRecovery, refreshAfterTerminal, scans]);

  const retryImport = useCallback(async () => {
    const current = rootRef.current;
    if (current) await startScan(current.sourceId);
  }, [startScan]);

  const continueReveal = useCallback(
    async (
      request: { targetId: string; folderId: string; token: number },
      startCursor: string,
      ticket: number,
      sourceId: string,
      startRevision: number,
      generation: number,
      budget: OperationBudget,
    ) => {
      let cursor: string | null = startCursor;
      let revision = startRevision;
      const contextLive = () =>
        alive.current &&
        request.token === revealToken.current &&
        ticket === selectionTicket.current &&
        selectedRef.current === request.folderId &&
        rootRef.current?.sourceId === sourceId &&
        generation === browseGeneration.current &&
        revision === browseRevision.current;
      const missing = () =>
        publishReveal({
          ...request,
          status: "missing",
          message: "That photo is no longer in this folder.",
        });
      const budgetExceeded = () =>
        publishReveal({
          ...request,
          status: "budget",
          message: `Stopped after checking ${REVEAL_PAGE_BUDGET} pages. The photo may be later in this folder.`,
        });
      const staleExhausted = () =>
        publishReveal({
          ...request,
          status: "error",
          message:
            "The library kept changing while finding that photo. Try again.",
        });
      const recoverFromStale = async (): Promise<boolean> => {
        if (!contextLive()) return false;
        if (budget.staleRecoveries >= MAX_STALE_RECOVERIES) {
          staleExhausted();
          return false;
        }
        if (budget.pagesUsed >= REVEAL_PAGE_BUDGET) {
          budgetExceeded();
          return false;
        }
        budget.pagesUsed += 1;
        budget.staleRecoveries += 1;
        try {
          const fresh = await bridge.listItems(request.folderId);
          if (!contextLive()) return false;
          revision = fresh.revision;
          browseRevision.current = fresh.revision;
          setLibrary((previous) => ({
            ...previous,
            items: fresh.items.map(toMediaItem),
          }));
          setTotalItems(fresh.totalItems);
          browseNextCursorRef.current = fresh.nextCursor;
          if (fresh.items.some((entry) => entry.id === request.targetId)) {
            publishReveal({ ...request, status: "focus" });
            return false;
          }
          if (!fresh.nextCursor) {
            missing();
            return false;
          }
          cursor = fresh.nextCursor;
          return true;
        } catch (inner) {
          if (!contextLive()) return false;
          publishReveal({
            ...request,
            status: "error",
            message: messageOf(inner),
          });
          return false;
        }
      };
      while (cursor) {
        if (!contextLive()) return;
        if (budget.pagesUsed >= REVEAL_PAGE_BUDGET) {
          budgetExceeded();
          return;
        }
        budget.pagesUsed += 1;
        publishReveal({ ...request, status: "loading", cursor });
        let page;
        try {
          page = await bridge.listMoreItems(request.folderId, cursor, 500);
        } catch (caught) {
          if (!contextLive()) return;
          if (
            caught instanceof CatalogError &&
            caught.code === "STALE_CURSOR"
          ) {
            if (await recoverFromStale()) continue;
            return;
          }
          publishReveal({
            ...request,
            status: "error",
            cursor,
            message: messageOf(caught),
          });
          return;
        }
        if (!contextLive()) return;
        if (page.revision !== revision) {
          if (await recoverFromStale()) continue;
          return;
        }
        setLibrary((previous) => {
          const seen = new Set(previous.items.map((entry) => entry.id));
          const nextItems = [...previous.items];
          for (const row of page.items) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            nextItems.push(toMediaItem(row));
          }
          return { ...previous, items: nextItems };
        });
        setTotalItems(page.totalItems);
        browseNextCursorRef.current = page.nextCursor;
        if (page.items.some((entry) => entry.id === request.targetId)) {
          publishReveal({ ...request, status: "focus" });
          return;
        }
        if (!page.nextCursor) {
          missing();
          return;
        }
        cursor = page.nextCursor;
      }
    },
    [bridge, publishReveal],
  );
  continueRevealRef.current = continueReveal;

  const selectFolder = useCallback(
    async (folderId: string) => {
      const current = rootRef.current;
      if (!current) return false;
      const pendingReveal = pendingRevealRef.current;
      pendingRevealRef.current = null;
      const requestedReveal =
        pendingReveal && pendingReveal.folderId === folderId
          ? pendingReveal
          : null;
      if (!requestedReveal) {
        revealToken.current += 1;
        revealBudgetRef.current = null;
        if (revealRef.current) publishReveal(null);
      } else {
        revealBudgetRef.current = {
          token: requestedReveal.token,
          pagesUsed: 0,
          staleRecoveries: 0,
        };
        publishReveal({ ...requestedReveal, status: "loading" });
      }
      const restoringNow = searchStateRef.current.restoring;
      if (restoringNow && restoringNow.folderId !== folderId) {
        restoringToken.current += 1;
        restoreBudgetRef.current = null;
        publishSearch((previous) => ({ ...previous, restoring: null }));
      }
      // Only the latest click may publish its items, even when an older read
      // answers last.
      const ticket = ++selectionTicket.current;
      browseGeneration.current += 1;
      browseWindowOp.current += 1;
      const otherRoot = rootsRef.current.find(
        (entry) =>
          entry.rootFolderId === folderId &&
          entry.sourceId !== current.sourceId,
      );
      if (otherRoot) {
        await (async () => {
          const ticket = ++switchTicket.current;
          const ownerTicket = ++navigationTicket.current;
          navigationOwner.current = {
            sourceId: otherRoot.sourceId,
            ticket: ownerTicket,
          };
          let status: CatalogStatusPayload;
          try {
            status = await bridge.catalogStatus();
          } catch (caught) {
            if (ticket === switchTicket.current) {
              if (navigationOwner.current?.ticket === ownerTicket) {
                navigationOwner.current = null;
              }
            }
            throw caught;
          }
          if (!alive.current || ticket !== switchTicket.current) return;
          applyStatus(status);
          const fresh = status.roots.find(
            (entry) => entry.sourceId === otherRoot.sourceId,
          );
          if (fresh) await loadRoot(fresh);
          else if (ticket === switchTicket.current) {
            if (navigationOwner.current?.ticket === ownerTicket) {
              navigationOwner.current = null;
            }
          }
        })();
        return true;
      }
      // The selected folder is always the catalog id the caller named; an
      // empty id is not a folder and never becomes a selection.
      if (!folderId) return false;
      const op = ++folderOp.current;
      // A deliberate switch owns the banner from here: whatever a previous
      // folder read reports later is stale and must not replace it.
      bannerOp.current = op;
      setError("");
      publishRecovery(null);
      // This selection owns the visible grid until its item page and its child
      // page have settled, so a terminal refresh must not read or publish for
      // the folder it can still see.
      pendingSelection.current = ticket;
      try {
        let page: ListItemsPayload;
        let locatedWindow: LocateCatalogItemPayload | null = null;
        let revealMissing = false;
        if (requestedReveal) {
          const located = await bridge.locateCatalogItem({
            folderId,
            mode: "browse",
            itemId: requestedReveal.targetId,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (
            !alive.current ||
            rootRef.current?.sourceId !== current.sourceId ||
            ticket !== selectionTicket.current
          )
            return false;
          if (located.found) {
            locatedWindow = located;
            page = {
              items: located.items,
              nextCursor: located.nextCursor,
              totalItems: located.totalItems,
              revision: located.revision,
            };
          } else {
            // The exact id no longer belongs here: show the refreshed first
            // page and announce the missing photo instead of focusing another
            // item with the same name.
            revealMissing = true;
            page = await bridge.listItems(folderId);
            if (
              !alive.current ||
              rootRef.current?.sourceId !== current.sourceId ||
              ticket !== selectionTicket.current
            )
              return false;
          }
        } else {
          page = await bridge.listItems(folderId);
          if (
            !alive.current ||
            rootRef.current?.sourceId !== current.sourceId ||
            ticket !== selectionTicket.current
          )
            return false;
        }
        if (folderId !== selectedRef.current) {
          // Only a scope change invalidates a pending search load; selecting
          // the current folder or a failed navigation must not strand it.
          invalidateSearchRequests();
        }
        setSelected(folderId);
        selectedRef.current = folderId;
        setTotalItems(page.totalItems);
        browseNextCursorRef.current = page.nextCursor;
        browseRevision.current = page.revision;
        publishBrowseWindow(
          locatedWindow
            ? {
                previousCursor: locatedWindow.previousCursor,
                nextCursor: locatedWindow.nextCursor,
                startIndex: locatedWindow.startIndex,
                anchorItemId: requestedReveal?.targetId ?? null,
              }
            : null,
        );
        // Browsing stays available during an import: a folder page that has
        // rows must leave the pre-import empty phase behind.
        setPhase(
          current.itemCount > 0 || page.totalItems > 0 ? "ready" : "empty",
        );
        setLibrary((previous) => ({
          ...previous,
          items: page.items.map(toMediaItem),
        }));
        if (requestedReveal) {
          if (locatedWindow) {
            publishReveal({ ...requestedReveal, status: "focus" });
          } else if (revealMissing) {
            publishReveal({
              ...requestedReveal,
              status: "missing",
              message: "That photo is no longer in this folder.",
            });
          }
        }
        // A folder's direct children are loaded only when it is selected or
        // expanded, so a children-only folder can offer its real subfolders.
        await ensureChildren(folderId);
        const live = rootRef.current;
        // The preference belongs to the selection that just landed: a newer
        // selection has already stored its own choice, and this older child
        // page answering later must not overwrite it.
        if (
          !alive.current ||
          ticket !== selectionTicket.current ||
          !live ||
          live.sourceId !== current.sourceId
        ) {
          return false;
        }
        if (folderId === live.rootFolderId) {
          clearRememberedFolder();
        } else {
          const ancestors = folderAncestors(
            folderPagesRef.current,
            live.rootFolderId,
            folderId,
          );
          if (ancestors) {
            rememberFolder({
              sourceId: live.sourceId,
              folderId,
              ancestors,
            });
          }
        }
        return true;
      } catch (caught) {
        if (
          requestedReveal &&
          alive.current &&
          ticket === selectionTicket.current &&
          rootRef.current?.sourceId === current.sourceId
        ) {
          revealBudgetRef.current = null;
          publishReveal({
            ...requestedReveal,
            status: "error",
            message: messageOf(caught),
          });
          return false;
        }
        if (
          alive.current &&
          ticket === selectionTicket.current &&
          rootRef.current?.sourceId === current.sourceId &&
          op >= bannerOp.current
        ) {
          bannerOp.current = op;
          publishRecovery({
            kind: "folder",
            folderId,
            read: "items",
            sourceId: current.sourceId,
            message: messageOf(caught),
            op,
          });
        }
        return false;
      } finally {
        // Release ownership only for this selection: a newer one has already
        // claimed it. A refresh that queued behind the settled selection now
        // reads the folder that is actually on screen.
        if (pendingSelection.current === ticket) {
          pendingSelection.current = null;
          flushDeferredRefresh();
        }
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing child-loading capture; review callback identity when changing folder expansion.
    [
      applyStatus,
      bridge,
      flushDeferredRefresh,
      invalidateSearchRequests,
      loadRoot,
      publishBrowseWindow,
      publishRecovery,
      publishReveal,
      publishSearch,
    ],
  );

  const loadBrowseWindow = useCallback(
    async (direction: "previous" | "next") => {
      const current = rootRef.current;
      const folderId = selectedRef.current;
      const shown = browseWindowRef.current;
      const cursor =
        direction === "previous" ? shown?.previousCursor : shown?.nextCursor;
      const anchorId = shown?.anchorItemId ?? null;
      if (!current || !folderId || !cursor) return;
      const op = ++browseWindowOp.current;
      const ticket = selectionTicket.current;
      const generation = browseGeneration.current;
      const contextLive = () =>
        alive.current &&
        op === browseWindowOp.current &&
        ticket === selectionTicket.current &&
        selectedRef.current === folderId &&
        rootRef.current?.sourceId === current.sourceId &&
        generation === browseGeneration.current;
      const recoverAnchor = async () => {
        // Remove obsolete adjacent controls immediately; rows and replacement
        // controls then publish together once the single re-locate settles.
        publishBrowseWindow(null);
        if (!anchorId) {
          notify("Library changed. Reloaded this folder.");
          void selectFolder(folderId);
          return;
        }
        try {
          const relocated = await bridge.locateCatalogItem({
            folderId,
            mode: "browse",
            itemId: anchorId,
            limit: LOCATE_PAGE_LIMIT,
          });
          if (!contextLive()) return;
          if (relocated.found) {
            browseNextCursorRef.current = relocated.nextCursor;
            browseRevision.current = relocated.revision;
            publishBrowseWindow({
              previousCursor: relocated.previousCursor,
              nextCursor: relocated.nextCursor,
              startIndex: relocated.startIndex,
              anchorItemId: anchorId,
            });
            setTotalItems(relocated.totalItems);
            setLibrary((previous) => ({
              ...previous,
              items: relocated.items.map(toMediaItem),
            }));
            if (relocated.items.some((entry) => entry.id === anchorId)) {
              publishReveal({
                targetId: anchorId,
                folderId,
                token: revealToken.current,
                status: "focus",
              });
            }
            return;
          }
          const first = await bridge.listItems(folderId);
          if (!contextLive()) return;
          browseNextCursorRef.current = first.nextCursor;
          browseRevision.current = first.revision;
          publishBrowseWindow(null);
          setTotalItems(first.totalItems);
          setLibrary((previous) => ({
            ...previous,
            items: first.items.map(toMediaItem),
          }));
          publishReveal({
            targetId: anchorId,
            folderId,
            token: revealToken.current,
            status: "missing",
            message: "That photo is no longer in this folder.",
          });
        } catch (caught) {
          if (!contextLive()) return;
          publishRecovery({
            kind: "folder",
            folderId,
            read: "items",
            sourceId: current.sourceId,
            message: messageOf(caught),
            op: ++folderOp.current,
          });
        }
      };
      try {
        const located = await bridge.locateCatalogItem({
          folderId,
          mode: "browse",
          cursor,
          limit: LOCATE_PAGE_LIMIT,
        });
        if (!contextLive()) return;
        if (
          !located.found ||
          (browseRevision.current !== null &&
            located.revision !== browseRevision.current)
        ) {
          await recoverAnchor();
          return;
        }
        browseNextCursorRef.current = located.nextCursor;
        browseRevision.current = located.revision;
        publishBrowseWindow({
          previousCursor: located.previousCursor,
          nextCursor: located.nextCursor,
          startIndex: located.startIndex,
          anchorItemId: anchorId,
        });
        setTotalItems(located.totalItems);
        setLibrary((previous) => ({
          ...previous,
          items: located.items.map(toMediaItem),
        }));
      } catch (caught) {
        if (!contextLive()) return;
        if (caught instanceof CatalogError && caught.code === "STALE_CURSOR") {
          await recoverAnchor();
          return;
        }
        publishRecovery({
          kind: "folder",
          folderId,
          read: "items",
          sourceId: current.sourceId,
          message: messageOf(caught),
          op: ++folderOp.current,
        });
      }
    },
    [
      bridge,
      notify,
      publishBrowseWindow,
      publishRecovery,
      publishReveal,
      selectFolder,
    ],
  );

  const retryReveal = useCallback(() => {
    const shown = revealRef.current;
    if (!shown || shown.status !== "error") return;
    const current = rootRef.current;
    if (!current) return;
    if (!shown.cursor || selectedRef.current !== shown.folderId) {
      pendingRevealRef.current = {
        targetId: shown.targetId,
        folderId: shown.folderId,
        token: shown.token,
      };
      publishReveal({ ...shown, status: "loading" });
      void selectFolder(shown.folderId);
      return;
    }
    const revision = browseRevision.current;
    if (revision === null) return;
    const budget: OperationBudget = {
      token: shown.token,
      pagesUsed: 0,
      staleRecoveries: 0,
    };
    revealBudgetRef.current = budget;
    void continueReveal(
      {
        targetId: shown.targetId,
        folderId: shown.folderId,
        token: shown.token,
      },
      shown.cursor,
      selectionTicket.current,
      current.sourceId,
      revision,
      browseGeneration.current,
      budget,
    );
  }, [continueReveal, publishReveal, selectFolder]);

  const acknowledgeRevealFocus = useCallback(
    (itemId: string) => {
      publishReveal((shown) =>
        shown && shown.status === "focus" && shown.targetId === itemId
          ? null
          : shown,
      );
    },
    [publishReveal],
  );

  const openSearchResultFolder = useCallback(
    (folderId: string, itemId: string, destination: boolean) => {
      const scope = selectedRef.current;
      const applied = searchStateRef.current.applied;
      if (
        !scope ||
        !applied ||
        applied.folderId !== scope ||
        !applied.raw.trim()
      )
        return;
      publishSearchReturn({
        folderId: applied.folderId,
        query: applied.raw,
        itemId,
      });
      searchInputRef.current = "";
      searchInputToken.current += 1;
      setSearchInputState("");
      appliedSearchRawRef.current = "";
      setAppliedSearchRaw("");
      invalidateSearchRequests();
      restoreBudgetRef.current = null;
      publishSearch((previous) => emptySearch(previous));
      revealToken.current += 1;
      pendingRevealRef.current = null;
      publishReveal(null);
      if (destination) {
        const token = ++revealToken.current;
        const request = { targetId: itemId, folderId, token };
        pendingRevealRef.current = request;
        publishReveal({ ...request, status: "loading" });
      }
      void selectFolder(folderId);
    },
    [
      invalidateSearchRequests,
      publishReveal,
      publishSearch,
      publishSearchReturn,
      selectFolder,
    ],
  );

  const returnToSearch = useCallback(() => {
    const point = searchReturnRef.current;
    if (!point) return;
    revealToken.current += 1;
    pendingRevealRef.current = null;
    publishReveal(null);
    searchInputRef.current = point.query;
    searchInputToken.current += 1;
    setSearchInputState(point.query);
    appliedSearchRawRef.current = point.query;
    setAppliedSearchRaw(point.query);
    invalidateSearchRequests();
    const token = ++restoringToken.current;
    restoreBudgetRef.current = {
      token,
      pagesUsed: 0,
      staleRecoveries: 0,
    };
    publishSearch((previous) => ({
      ...emptySearch(previous),
      status: "loading",
      restoring: { ...point, token },
      focusSearchRequest: previous.focusSearchRequest + 1,
    }));
    if (selectedRef.current !== point.folderId) {
      void (async () => {
        const opened = await selectFolder(point.folderId);
        if (restoringToken.current !== token) return;
        if (opened) return;
        if (selectedRef.current === point.folderId) return;
        // Reopening the original scope failed. Keep the return intent so Back
        // to search can be retried from the destination folder.
        if (!searchStateRef.current.restoring) return;
        searchInputRef.current = "";
        searchInputToken.current += 1;
        setSearchInputState("");
        appliedSearchRawRef.current = "";
        setAppliedSearchRaw("");
        invalidateSearchRequests();
        restoreBudgetRef.current = null;
        publishSearch((previous) => emptySearch(previous));
      })();
    } else {
      setSearchReloadKey((key) => key + 1);
    }
  }, [invalidateSearchRequests, publishReveal, publishSearch, selectFolder]);

  const switchRoot = useCallback(
    async (sourceId: string) => {
      if (rootRef.current?.sourceId === sourceId) return;
      // A remembered selection belongs to the library it was picked in.
      clearRememberedFolder();
      // Claim the switch before the first await: two clicks resolving their
      // status calls in reverse order must not load the older one.
      const ticket = ++switchTicket.current;
      const ownerTicket = ++navigationTicket.current;
      navigationOwner.current = { sourceId, ticket: ownerTicket };
      let status: CatalogStatusPayload;
      try {
        status = await bridge.catalogStatus();
      } catch (caught) {
        if (ticket === switchTicket.current) {
          if (navigationOwner.current?.ticket === ownerTicket) {
            navigationOwner.current = null;
          }
        }
        throw caught;
      }
      if (!alive.current || ticket !== switchTicket.current) return;
      applyStatus(status);
      const fresh = status.roots.find((entry) => entry.sourceId === sourceId);
      if (fresh) await loadRoot(fresh);
      else {
        if (ticket === switchTicket.current) {
          if (navigationOwner.current?.ticket === ownerTicket) {
            navigationOwner.current = null;
          }
        }
        setError("This library entry no longer exists.");
      }
    },
    [applyStatus, bridge, loadRoot],
  );

  const openOverlap = useCallback(async () => {
    const conflict = overlap;
    setOverlap(null);
    if (!conflict) return;
    await switchRoot(conflict.sourceId);
  }, [overlap, switchRoot]);

  const rebuild = useCallback(async () => {
    setBusy(true);
    setError("");
    try {
      await bridge.rebuildCatalog();
      await bootstrap();
    } catch (caught) {
      if (alive.current) setError(messageOf(caught));
    } finally {
      if (alive.current) setBusy(false);
    }
  }, [bootstrap, bridge]);

  const retryRecovery = useCallback(async () => {
    const action = recovery;
    if (!action) return;
    if (action.kind === "folder" && action.folderId) {
      if (action.more) await ensureChildren(action.folderId, true);
      else await selectFolder(action.folderId);
    } else if (action.kind === "refresh" && action.sourceId) {
      await refreshAfterTerminal(action.sourceId);
    } else {
      await bootstrap();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing child-loading capture; review effect scheduling when changing folder restoration.
  }, [bootstrap, recovery, refreshAfterTerminal, selectFolder]);

  const scan = root ? (scans[root.sourceId] ?? scanStatusOf(root)) : null;
  const cancelPending = scan ? pendingCancelJob === scan.jobId : false;
  const searchPending =
    Boolean(searchInput.trim()) &&
    searchInput.trim() !== appliedSearchRaw.trim();
  const searchActive = Boolean(searchInput.trim() || appliedSearchRaw.trim());
  const searchBusy =
    searchPending || (searchActive && searchState.status === "loading");

  return {
    phase,
    library,
    root,
    roots,
    selected,
    totalItems,
    error,
    notice,
    scan,
    overlap,
    replacement,
    busy,
    fileActions,
    recovery,
    cancelPending,
    canRebuildStore,
    previewCache,
    search: searchInput,
    setSearch,
    appliedSearch: appliedSearchRaw,
    searchPending,
    searchActive,
    searchBusy,
    searchItems: searchState.items,
    searchTrails: searchState.trails,
    searchTotal: searchState.total,
    searchNextCursor: searchState.nextCursor,
    searchPreviousCursor: searchState.previousCursor,
    searchPageDirection: searchState.pageDirection,
    searchRevision: searchState.revision,
    searchStatus: searchState.status,
    searchError: searchState.error,
    searchErrorCode: searchState.errorCode,
    searchPageStatus: searchState.pageStatus,
    searchPageError: searchState.pageError,
    searchApplied: searchState.applied,
    searchReturn,
    searchFocusItemId: searchState.focusItemId,
    searchFocusRequest: searchState.focusSearchRequest,
    searchFeedback: searchState.feedback,
    searchQueryError: searchState.queryError,
    searchStalePaused: searchState.stalePaused,
    searchRestoring: Boolean(searchState.restoring),
    reveal,
    revealFocusId: reveal?.status === "focus" ? reveal.targetId : null,
    loadMoreSearch,
    loadPreviousSearch,
    browsePreviousCursor: browseWindow?.previousCursor ?? null,
    browseNextCursor: browseWindow?.nextCursor ?? null,
    browseStartIndex: browseWindow?.startIndex ?? null,
    loadBrowseWindow,
    retrySearch,
    retrySearchPage,
    retryReveal,
    acknowledgeRevealFocus,
    acknowledgeSearchFocus,
    openSearchResultFolder,
    returnToSearch,
    addFolder,
    confirmReplacement,
    dismissReplacement,
    cancelImport,
    retryImport,
    selectFolder,
    expandFolder,
    loadMoreFolders,
    folderCursors,
    switchRoot,
    openOverlap,
    dismissOverlap,
    rebuild,
    retryStartup: bootstrap,
    retryRecovery,
  };
}

export type CatalogController = ReturnType<typeof useCatalogSession>;
