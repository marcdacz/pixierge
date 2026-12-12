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
  sourceId?: string;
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
  const [recovery, setRecovery] = useState<CatalogRecovery | null>(null);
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
  const switchTicket = useRef(0);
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
      setRecovery(null);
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
    [bridge, publishPages],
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
        setRecovery(null);
      } catch (caught) {
        if (alive.current && epoch === folderEpoch.current) {
          setRecovery({
            kind: "folder",
            folderId,
            more,
            sourceId: current.sourceId,
            message: messageOf(caught),
          });
        }
      } finally {
        folderLoading.current.delete(folderId);
      }
    },
    [bridge, publishPages],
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

  /** Re-read the catalog after a terminal message; no counter arithmetic. */
  const refreshAfterTerminal = useCallback(
    async (sourceId: string) => {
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
        // A root/folder load owns the visible state right now; advancing the
        // load ticket here would cancel that navigation.
        if (navigation.current) return;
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
        setRecovery(null);
      } catch (caught) {
        if (!alive.current) return;
        // A rejected refresh for a superseded job must not publish recovery.
        if (jobId && bridge.registry.jobForSource(sourceId)?.jobId !== jobId) {
          return;
        }
        if (rootRef.current?.sourceId !== sourceId) return;
        setRecovery({
          kind: "refresh",
          sourceId,
          message:
            caught instanceof Error && caught.message
              ? caught.message
              : "The import finished, but this library could not be refreshed. Try again.",
        });
      }
    },
    [applyStatus, bridge, publishPages],
  );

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
      // Scan failures live in the scan banner, tied to this job and source.
      if (job.terminal) setRecovery(null);
    });
  }, [bridge, enabled, refreshAfterTerminal]);

  const startScan = useCallback(
    async (sourceId: string) => {
      setError("");
      setRecovery(null);
      try {
        // The registry is authoritative: it replays any frames that beat this
        // promise, including a terminal, so nothing is overwritten here.
        await bridge.scanSource(sourceId);
      } catch (caught) {
        if (!alive.current) return;
        if (rootRef.current?.sourceId === sourceId) {
          setRecovery({
            kind: "startup",
            sourceId,
            message: messageOf(caught),
          });
        }
      }
    },
    [bridge],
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
        setRecovery({
          kind: "startup",
          sourceId: current.sourceId,
          message: messageOf(caught),
        });
      }
    } finally {
      if (!keepPending && pendingCancelJobRef.current === jobId) {
        pendingCancelJobRef.current = null;
        setPendingCancelJob(null);
      }
    }
  }, [bridge, refreshAfterTerminal, scans]);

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
      const resolved = folderId === "field" ? current.rootFolderId : folderId;
      setError("");
      setRecovery(null);
      try {
        const page = await bridge.listItems(resolved);
        if (
          !alive.current ||
          rootRef.current?.sourceId !== current.sourceId ||
          ticket !== selectionTicket.current
        )
          return;
        setSelected(resolved);
        selectedRef.current = resolved;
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
        await ensureChildren(resolved);
        const live = rootRef.current;
        if (!alive.current || !live || live.sourceId !== current.sourceId) {
          return;
        }
        if (resolved === live.rootFolderId) {
          clearRememberedFolder();
        } else {
          const ancestors = folderAncestors(
            folderPagesRef.current,
            live.rootFolderId,
            resolved,
          );
          if (ancestors) {
            rememberFolder({
              sourceId: live.sourceId,
              folderId: resolved,
              ancestors,
            });
          }
        }
      } catch (caught) {
        if (alive.current && ticket === selectionTicket.current) {
          setRecovery({
            kind: "folder",
            folderId: resolved,
            sourceId: current.sourceId,
            message: messageOf(caught),
          });
        }
      }
    },
    [applyStatus, bridge, loadRoot],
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
