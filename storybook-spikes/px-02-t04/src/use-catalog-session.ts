import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaFolder } from "@baseline/model";
import {
  availabilityBanner,
  pickStartupRoot,
  scanBanner,
  type CatalogAdapter,
  type CatalogBanner,
  type CatalogError,
  type CatalogFolder,
  type CatalogItem,
  type CatalogRoot,
  type CatalogStatus,
  type ScanFrame,
  type ScanProgress,
  type ScanTerminal,
} from "./mock-catalog";
import { retryFailureBanner, retryResultApplies } from "./session-rules";

export type CatalogPhase = "reopening" | "ready" | "empty" | "recovery";

type Data = {
  status: CatalogStatus | null;
  roots: CatalogRoot[];
  folders: CatalogFolder[];
  folderSource: Record<string, string>;
  selectedFolderId: string | null;
  items: CatalogItem[];
};

const emptyData: Data = {
  status: null,
  roots: [],
  folders: [],
  folderSource: {},
  selectedFolderId: null,
  items: [],
};

const HOME_PATH = "/Users/marcdacz";
const NEXT_PATH = "/Users/marcdacz/Trips";

/**
 * Session logic for the prototype only. It replays the approved startup
 * order (last viewed library, otherwise the first registered library,
 * otherwise Add folder), installs one scan listener, and scopes every
 * progress, terminal and cancel outcome to the job that produced it.
 */
export function useCatalogSession({
  adapter,
  lastViewedSourceId = null,
}: {
  adapter: CatalogAdapter;
  lastViewedSourceId?: string | null;
}) {
  const [phase, setPhase] = useState<CatalogPhase>("reopening");
  const [data, setData] = useState<Data>(emptyData);
  const [busy, setBusy] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<{
    sourceId: string;
    message: string;
  } | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<CatalogError | null>(null);
  const [notice, setNotice] = useState("");
  const [live, setLive] = useState<Record<string, ScanProgress>>({});
  const [cancellingJobId, setCancellingJobId] = useState<string | null>(null);
  const [lastViewed, setLastViewed] = useState<string | null>(lastViewedSourceId);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const folderRequest = useRef(0);
  const folderSourceRef = useRef<Record<string, string>>({});
  const selectedFolderRef = useRef<string | null>(null);

  folderSourceRef.current = data.folderSource;
  selectedFolderRef.current = data.selectedFolderId;

  const notify = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 4500);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  const applyTerminal = useCallback(
    async (frame: ScanTerminal) => {
      setLive((previous) => {
        if (!previous[frame.sourceId]) return previous;
        const next = { ...previous };
        delete next[frame.sourceId];
        return next;
      });
      setCancellingJobId((previous) =>
        previous === frame.jobId ? null : previous,
      );
      const status = await adapter.status();
      const originFolderId = selectedFolderRef.current;
      const items =
        originFolderId && folderSourceRef.current[originFolderId] === frame.sourceId
          ? await adapter.items(originFolderId)
          : null;
      setData((previous) => ({
        ...previous,
        status,
        roots: status.roots,
        // Retained rows: a committed count never shrinks, and a late terminal
        // message for a library the user left must not replace the grid.
        items:
          items && retryResultApplies(originFolderId, previous.selectedFolderId)
            ? items
            : previous.items,
      }));
      if (frame.state === "completed") {
        notify(
          `Import finished. ${frame.itemsAdded.toLocaleString()} images indexed.`,
        );
      }
    },
    [adapter, notify],
  );

  // One listener for the whole session, installed before any command runs.
  // An envelope for a job this session never accepted is ignored.
  useEffect(() => {
    const unsubscribe = adapter.subscribeScan((frame: ScanFrame) => {
      if (frame.kind === "progress") {
        setLive((previous) => {
          const current = previous[frame.sourceId];
          if (current && current.jobId !== frame.jobId) return previous;
          if (current && frame.seq <= current.seq) return previous;
          return { ...previous, [frame.sourceId]: frame };
        });
        return;
      }
      void applyTerminal(frame);
    });
    return unsubscribe;
  }, [adapter, applyTerminal]);

  const readTree = useCallback(
    async (roots: CatalogRoot[]) => {
      const batches = await Promise.all(
        roots.map((root) => adapter.folders(root.sourceId)),
      );
      const folderSource: Record<string, string> = {};
      roots.forEach((root, index) => {
        for (const folder of batches[index]) folderSource[folder.id] = root.sourceId;
      });
      return { folders: batches.flat(), folderSource };
    },
    [adapter],
  );

  useEffect(() => {
    let alive = true;
    void (async () => {
      const status = await adapter.status();
      if (!alive) return;
      if (status.status === "recoveryRequired") {
        setData({ ...emptyData, status, roots: status.roots });
        setPhase("recovery");
        return;
      }
      const start = pickStartupRoot(status, lastViewedSourceId);
      const tree = await readTree(status.roots);
      if (!live) return;
      if (!start) {
        setData({
          status,
          roots: status.roots,
          folders: tree.folders,
          folderSource: tree.folderSource,
          selectedFolderId: null,
          items: [],
        });
        setPhase("empty");
        return;
      }
      const items = await adapter.items(start.rootFolderId);
      if (!live) return;
      setData({
        status,
        roots: status.roots,
        folders: tree.folders,
        folderSource: tree.folderSource,
        selectedFolderId: start.rootFolderId,
        items,
      });
      setLastViewed(start.sourceId);
      setPhase("ready");
    })();
    return () => {
      alive = false;
    };
  }, [adapter, readTree, lastViewedSourceId]);

  const selectFolder = useCallback(
    async (folderId: string) => {
      if (!data.folderSource[folderId]) return;
      const request = ++folderRequest.current;
      setBusy(true);
      const items = await adapter.items(folderId);
      // Ignore a late read for a folder the user already left.
      if (request !== folderRequest.current) return;
      setData((previous) => ({ ...previous, selectedFolderId: folderId, items }));
      const sourceId = data.folderSource[folderId];
      if (sourceId) setLastViewed(sourceId);
      if (retryError && retryError.sourceId !== sourceId) setRetryError(null);
      setBusy(false);
    },
    [adapter, data.folderSource, retryError],
  );

  const openAddDialog = useCallback(() => {
    setDialogOpen(true);
    setAddError(null);
  }, []);

  const closeAddDialog = useCallback(() => {
    setDialogOpen(false);
    setAddError(null);
  }, []);

  const chooseFolder = useCallback(
    async (rootPath: string = HOME_PATH) => {
      setAdding(true);
      setAddError(null);
      const result = await adapter.addFolder(rootPath);
      if ("code" in result) {
        setAddError(result);
        setAdding(false);
        return;
      }
      const status = await adapter.status();
      const tree = await readTree(status.roots);
      const root = status.roots.find((entry) => entry.sourceId === result.sourceId);
      if (!root) {
        setAdding(false);
        return;
      }
      const items = await adapter.items(root.rootFolderId);
      setData({
        status,
        roots: status.roots,
        folders: tree.folders,
        folderSource: tree.folderSource,
        selectedFolderId: root.rootFolderId,
        items,
      });
      setLastViewed(root.sourceId);
      setAdding(false);
      setDialogOpen(false);
      setPhase("ready");
      notify(
        result.created
          ? `Folder added. ${root.itemCount.toLocaleString()} images ready to browse.`
          : "Folder already in your library.",
      );
    },
    [adapter, notify, readTree],
  );

  const openExisting = useCallback(
    (sourceId: string) => {
      const root = data.roots.find((entry) => entry.sourceId === sourceId);
      if (!root) return;
      setDialogOpen(false);
      setAddError(null);
      void selectFolder(root.rootFolderId);
    },
    [data.roots, selectFolder],
  );

  /** Explicit retry only: a new job, never an automatic one. */
  const retryScan = useCallback(async () => {
    const originFolderId = data.selectedFolderId;
    const sourceId = originFolderId ? data.folderSource[originFolderId] : null;
    const root = data.roots.find((entry) => entry.sourceId === sourceId);
    if (!root || retrying) return;
    setRetrying(true);
    setRetryError(null);
    try {
      const started = await adapter.startScan(root.sourceId);
      setData((previous) => ({
        ...previous,
        roots: previous.roots.map((entry) =>
          entry.sourceId === started.sourceId
            ? {
                ...entry,
                scanState: "running",
                lastScan: entry.lastScan
                  ? { ...entry.lastScan, state: "running", finishedAt: null }
                  : null,
              }
            : entry,
        ),
      }));
    } catch (error) {
      // Keep the committed grid and the interrupted state; the error is inline
      // with one explicit retry, never an automatic one.
      const status = await adapter.status();
      setData((previous) => ({ ...previous, status, roots: status.roots }));
      setRetryError(
        error instanceof Error
          ? { sourceId: root.sourceId, message: error.message }
          : {
              sourceId: root.sourceId,
              message: "The import couldn't start. Try again.",
            },
      );
    } finally {
      setRetrying(false);
    }
  }, [adapter, data, retrying]);

  /**
   * Cancel addresses the job the user is looking at, not a library. The
   * control disables on submit; the terminal envelope clears it.
   */
  const cancelScan = useCallback(async () => {
    const sourceId = activeSourceId(data);
    const progress = sourceId ? live[sourceId] : null;
    if (!sourceId || !progress) {
      notify("This import already stopped.");
      return;
    }
    setCancellingJobId(progress.jobId);
    const result = await adapter.cancelScan(progress.jobId);
    if (result.status === "notRunning") {
      setCancellingJobId(null);
      notify("This import already stopped.");
      const status = await adapter.status();
      setData((previous) => ({ ...previous, status, roots: status.roots }));
    }
  }, [adapter, data, live, notify]);

  const rebuild = useCallback(async () => {
    const status = await adapter.rebuild();
    setData({
      status,
      roots: status.roots,
      folders: [],
      folderSource: {},
      selectedFolderId: null,
      items: [],
    });
    setPhase("empty");
    setLive({});
    setCancellingJobId(null);
    notify("New library started.");
  }, [adapter, notify]);

  const activeRoot =
    data.roots.find(
      (root) => root.sourceId === data.folderSource[data.selectedFolderId ?? ""],
    ) ?? null;
  const activeProgress = activeRoot ? live[activeRoot.sourceId] ?? null : null;
  const cancelling =
    cancellingJobId !== null && activeProgress?.jobId === cancellingJobId;
  const scopedRetryError =
    retryError && retryError.sourceId === activeRoot?.sourceId ? retryError : null;
  const banners: CatalogBanner[] = [
    availabilityBanner(activeRoot),
    scopedRetryError
      ? retryFailureBanner(scopedRetryError.message)
      : scanBanner(activeRoot, activeProgress, cancelling),
  ].filter((banner): banner is CatalogBanner => banner !== null);

  const rootById = new Map(data.roots.map((root) => [root.sourceId, root]));
  const mediaFolders: MediaFolder[] = data.folders.map((entry) => {
    const rootName =
      rootById.get(data.folderSource[entry.id] ?? "")?.displayName ?? entry.name;
    return {
      id: entry.id,
      parentId: entry.parentId ?? undefined,
      name: entry.name,
      path: entry.relativePath ? `${rootName} / ${entry.relativePath}` : rootName,
      count: entry.itemCount,
    };
  });
  const folder =
    mediaFolders.find((entry) => entry.id === data.selectedFolderId) ?? null;

  return {
    phase,
    status: data.status,
    roots: data.roots,
    folders: mediaFolders,
    selectedFolderId: data.selectedFolderId,
    folder,
    activeRoot,
    items: data.items,
    sourceAvailable: (activeRoot?.availability ?? "available") === "available",
    banners,
    busy,
    retrying,
    cancelling,
    dialogOpen,
    adding,
    addError,
    notice,
    lastViewed,
    selectFolder,
    openAddDialog,
    closeAddDialog,
    chooseFolder,
    openExisting,
    retryScan,
    cancelScan,
    rebuild,
  };
}

function activeSourceId(data: Data): string | null {
  const folderId = data.selectedFolderId;
  return folderId ? data.folderSource[folderId] ?? null : null;
}
