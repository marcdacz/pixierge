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
  toMediaItem,
  type AddLibraryPayload,
  type CatalogBridge,
  type CatalogStatusPayload,
  type Conflict,
  type FolderSummary,
  type ListFoldersPayload,
  type RememberedFolder,
  type RootSummary,
} from "./catalog-bridge";
import { PreviewCache } from "./catalog-preview";
import type { Library, MediaFolder } from "./model";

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
  addFolder: () => Promise<void>;
  confirmReplacement: () => Promise<void>;
  dismissReplacement: () => void;
  cancelImport: () => Promise<void>;
  retryImport: () => Promise<void>;
  selectFolder: (folderId: string) => Promise<void>;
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
        // Keep the restored/expanded ancestor chain visible after an import;
        // the branch walk follows cursors only where the chain needs it.
        const ancestors =
          folderAncestors(folderPagesRef.current, fresh.rootFolderId, folder) ??
          [];
        const rootPage = await bridge.listFolders(fresh.sourceId);
        const itemsPage = await bridge.listItems(folder);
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
        setRoot(fresh);
        rootRef.current = fresh;
        publishPages(pages);
        setLibrary({
          folders: libraryFolders(rootsRef.current, pages),
          items: itemsPage.items.map(toMediaItem),
        });
        setTotalItems(itemsPage.totalItems);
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
  }, [bridge, publishRecovery, refreshAfterTerminal, scans]);

  const retryImport = useCallback(async () => {
    const current = rootRef.current;
    if (current) await startScan(current.sourceId);
  }, [startScan]);

  const selectFolder = useCallback(
    async (folderId: string) => {
      const current = rootRef.current;
      if (!current) return;
      // Only the latest click may publish its items, even when an older read
      // answers last.
      const ticket = ++selectionTicket.current;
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
        return;
      }
      // The selected folder is always the catalog id the caller named; an
      // empty id is not a folder and never becomes a selection.
      if (!folderId) return;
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
        const page = await bridge.listItems(folderId);
        if (
          !alive.current ||
          rootRef.current?.sourceId !== current.sourceId ||
          ticket !== selectionTicket.current
        )
          return;
        setSelected(folderId);
        selectedRef.current = folderId;
        setTotalItems(page.totalItems);
        // Browsing stays available during an import: a folder page that has
        // rows must leave the pre-import empty phase behind.
        setPhase(
          current.itemCount > 0 || page.totalItems > 0 ? "ready" : "empty",
        );
        setLibrary((previous) => ({
          ...previous,
          items: page.items.map(toMediaItem),
        }));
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
          return;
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
      } catch (caught) {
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
    [applyStatus, bridge, flushDeferredRefresh, loadRoot, publishRecovery],
  );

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
  }, [bootstrap, recovery, refreshAfterTerminal, selectFolder]);

  const scan = root ? (scans[root.sourceId] ?? scanStatusOf(root)) : null;
  const cancelPending = scan ? pendingCancelJob === scan.jobId : false;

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
