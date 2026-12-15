import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { readLocalLibrary } from "./local-library";
import { useMediaSelection } from "./use-media-selection";
import { applySessionAction, type SessionAction } from "./session-actions";
import {
  descendantFolderIds,
  type BrowserState,
  type Library,
  type LibraryAdapter,
} from "./model";
import type { CatalogController } from "./use-catalog-session";
export type BrowserSessionOptions = {
  initialLibrary: Library;
  initialExpandedFolders?: string[];
  adapter?: LibraryAdapter;
  initialState?: BrowserState;
  initialSelection?: string[];
  brokenImage?: boolean;
  failFirstAction?: boolean;
  initialSidebarCollapsed?: boolean;
  initialPhotosOnly?: boolean;
  initialSearch?: string;
};
export function useBrowserSession(
  {
    initialLibrary,
    adapter,
    initialState = "ready",
    initialSelection = [],
    brokenImage = false,
    failFirstAction = false,
    initialSidebarCollapsed = false,
    initialPhotosOnly = false,
    initialSearch = "",
  }: BrowserSessionOptions,
  catalog?: CatalogController,
) {
  const [library, setLibrary] = useState<Library>(() => initialLibrary);
  const [state, setState] = useState(initialState),
    [error, setError] = useState(
      "This folder is unavailable. It may have moved or its permissions may have changed.",
    ),
    [selected, setSelected] = useState("field"),
    [size, setSize] = useState(192),
    [localSearch, setLocalSearch] = useState(initialSearch),
    [sidebarCollapsed, setSidebarCollapsed] = useState(initialSidebarCollapsed),
    [photosOnly, setPhotosOnly] = useState(initialPhotosOnly),
    [activeId, setActiveId] = useState<string | null>(null),
    [restoreId, setRestoreId] = useState<string | null>(null),
    [notice, setNotice] = useState("");
  const browserRoot = useRef<HTMLDivElement>(null),
    picker = useRef<HTMLDialogElement>(null),
    fileInput = useRef<HTMLInputElement>(null),
    controller = useRef<AbortController | null>(null),
    releaseLocal = useRef<(() => void) | null>(null),
    noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null),
    retryLocal = useRef(false),
    actionController = useRef<AbortController | null>(null),
    actionSequence = useRef(0),
    didFail = useRef(false);
  const [action, setAction] = useState<SessionAction | null>(null),
    [actionBusy, setActionBusy] = useState(false),
    [actionError, setActionError] = useState(""),
    [undo, setUndo] = useState<{ library: Library; folder: string } | null>(
      null,
    );

  useEffect(
    () => () => {
      controller.current?.abort();
      actionController.current?.abort();
      releaseLocal.current?.();
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );
  const deferredLocalSearch = useDeferredValue(localSearch);
  const search = catalog ? catalog.search : localSearch;
  const setSearch = catalog ? catalog.setSearch : setLocalSearch;
  const deferredSearch = catalog ? catalog.appliedSearch : deferredLocalSearch;
  // In durable mode the catalog is the only source of folders and items. The
  // current folder is whatever catalog id the controller published; there is
  // no fixture id to fall back to, so an empty string simply selects nothing
  // until the first page lands.
  const libraryView = catalog ? catalog.library : library;
  const selectedView = catalog ? catalog.selected : selected;
  const stateView: BrowserState = catalog
    ? catalog.phase === "loading" || catalog.phase === "idle"
      ? "loading"
      : catalog.phase === "ready"
        ? "ready"
        : catalog.phase === "empty"
          ? "empty"
          : "error"
    : state;
  const errorView = catalog ? catalog.error : error;
  const items = useMemo(() => {
    let list;
    if (catalog) {
      list = catalog.searchActive ? catalog.searchItems : libraryView.items;
    } else {
      const folderIds = descendantFolderIds(libraryView.folders, selectedView);
      const query = deferredLocalSearch.trim().toLocaleLowerCase();
      list = libraryView.items.filter(
        (i) =>
          (selectedView === "field" || folderIds.has(i.folderId)) &&
          (!query || i.name.toLocaleLowerCase().includes(query)),
      );
    }
    return brokenImage
      ? list.map((i, n) =>
          n === 0
            ? {
                ...i,
                thumbnail: "/photos/missing.jpg",
                full: "/photos/missing.jpg",
              }
            : i,
        )
      : list;
  }, [catalog, libraryView, selectedView, brokenImage, deferredLocalSearch]);
  const selection = useMediaSelection(items.length, initialSelection);
  // Switching library or folder in durable mode starts from a clean view:
  // no stale selection, viewer or search from the previous library. The
  // controller object is recreated every render, so the mode flag is the dependency.
  const catalogMode = Boolean(catalog);
  useEffect(() => {
    if (!catalogMode) return;
    selection.cancel();
    setActiveId(null);
    setRestoreId(null);
    // selection is intentionally not a dependency; it changes every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [catalogMode, selectedView]);

  function focusSelectionControl() {
    requestAnimationFrame(() =>
      Array.from(
        browserRoot.current?.querySelectorAll<HTMLButtonElement>(
          ".select-start",
        ) || [],
      )
        .find((node) => node.getClientRects().length > 0)
        ?.focus(),
    );
  }
  function cancelSelection() {
    selection.cancel();
    focusSelectionControl();
  }
  async function performAction(target: string) {
    // Durable mode has no file actions until PX-06/PX-07.
    if (catalog) return;
    if (!action || !selection.count || actionController.current) return;
    setActionBusy(true);
    setActionError("");
    const request = new AbortController();
    actionController.current = request;
    await new Promise((resolve) => setTimeout(resolve, 180));
    if (request.signal.aborted) return;
    try {
      if (failFirstAction && !didFail.current) {
        didFail.current = true;
        throw new Error(
          "The action could not finish. Your selection is preserved. Try again.",
        );
      }
      const ids = new Set(
        items.filter((i) => selection.isSelected(i.id)).map((i) => i.id),
      );
      const next = applySessionAction(
        library,
        ids,
        action,
        target,
        ++actionSequence.current,
      );
      setUndo({ library, folder: selected });
      setLibrary(next);
      setAction(null);
      selection.cancel();
      focusSelectionControl();
      const destination = library.folders.find((f) => f.id === target)?.name;
      notify(
        `${ids.size} ${ids.size === 1 ? "image" : "images"} ${action === "delete" ? "deleted from session" : action === "move" ? `moved to ${destination}` : `copied to ${destination}`}.`,
        true,
      );
    } catch (e) {
      setActionError(
        e instanceof Error ? e.message : "Action failed. Try again.",
      );
    } finally {
      actionController.current = null;
      setActionBusy(false);
    }
  }
  const folder = libraryView.folders.find((f) => f.id === selectedView);
  function notify(message: string, persistent = false) {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    if (!persistent)
      noticeTimer.current = setTimeout(() => setNotice(""), 4000);
  }
  function replaceLibrary(next: Library) {
    selection.cancel();
    setUndo(null);
    setActiveId(null);
    releaseLocal.current?.();
    releaseLocal.current = null;
    setLibrary(next);
    setSelected("field");
    setLocalSearch("");
    setRestoreId(null);
    setState("ready");
    notify(
      `Folder added. ${next.items.length.toLocaleString()} images ready to browse.`,
    );
  }
  async function chooseDemo() {
    if (catalog) {
      await catalog.addFolder();
      return;
    }
    if (!adapter) return;
    retryLocal.current = false;
    picker.current?.close();
    controller.current?.abort();
    const request = new AbortController();
    controller.current = request;
    setState("loading");
    try {
      const next = await adapter.chooseFolder(request.signal);
      if (request.signal.aborted) return;
      if (next) replaceLibrary(next);
      else setState(library.items.length ? "ready" : "empty");
    } catch (e) {
      if (request.signal.aborted) return;
      setError(e instanceof Error ? e.message : "Unable to read this folder.");
      setState("error");
    }
  }
  function chooseLocal(files: FileList | null) {
    if (catalog) return;
    retryLocal.current = true;
    if (!files?.length) return;
    picker.current?.close();
    try {
      const local = readLocalLibrary(Array.from(files));
      replaceLibrary(local.library);
      releaseLocal.current = local.dispose;
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Unable to read this folder.",
      );
      setState("error");
    }
  }

  const active =
    activeId === null ? null : items.findIndex((item) => item.id === activeId);
  const viewerIndex = active !== null && active >= 0 ? active : null;
  const open = useCallback(
    (index: number) => {
      setRestoreId(null);
      setActiveId(items[index]?.id ?? null);
    },
    [items],
  );
  const navigate = useCallback(
    (index: number) => {
      setActiveId(items[index]?.id ?? null);
    },
    [items],
  );
  const close = useCallback(() => {
    if (activeId !== null) setRestoreId(activeId);
    setActiveId(null);
  }, [activeId]);
  function selectFolder(id: string) {
    if (selection.mode) return;
    if (catalog) {
      setRestoreId(null);
      void catalog.selectFolder(id);
      return;
    }
    setSelected(id);
    setRestoreId(null);
  }
  function toggleSidebar() {
    setRestoreId(null);
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    requestAnimationFrame(() =>
      browserRoot.current
        ?.querySelector<HTMLButtonElement>(
          next
            ? ".sidebar-restore"
            : '.sidebar button[aria-label="Collapse folders"]',
        )
        ?.focus(),
    );
  }
  function togglePhotoMode() {
    setRestoreId(null);
    setPhotosOnly((value) => !value);
  }
  function undoAction() {
    if (!undo || actionBusy) return;
    // A history transition also cancels replacement reads and restores browsing.
    controller.current?.abort();
    setState("ready");
    selection.cancel();
    setAction(null);
    setActiveId(null);
    setRestoreId(null);
    setLocalSearch("");
    setLibrary(undo.library);
    setSelected(undo.folder);
    setUndo(null);
    notify("Action undone.");
    focusSelectionControl();
  }
  function cancelRead() {
    if (catalog) {
      void catalog.cancelImport();
      return;
    }
    controller.current?.abort();
    setState(library.items.length ? "ready" : "empty");
  }
  function retryRead() {
    if (catalog) {
      if (
        catalog.scan &&
        ["interrupted", "failed", "cancelled", "partial"].includes(
          catalog.scan.state,
        )
      )
        void catalog.retryImport();
      else void catalog.retryStartup();
      return;
    }
    if (retryLocal.current) fileInput.current?.click();
    else void chooseDemo();
  }
  function beginAction(kind: SessionAction) {
    setActionError("");
    setAction(kind);
  }
  function closeAction() {
    if (!actionBusy) setAction(null);
  }
  return {
    items,
    cancelRead,
    retryRead,
    beginAction,
    closeAction,
    library: libraryView,
    state: stateView,
    error: errorView,
    selected: selectedView,
    catalog,
    previewCache: catalog?.previewCache,
    totalItems: catalog?.totalItems ?? items.length,
    size,
    setSize,
    search,
    setSearch,
    sidebarCollapsed,
    photosOnly,
    restoreId,
    setRestoreId,
    notice,
    browserRoot,
    picker,
    fileInput,
    action,
    actionBusy,
    actionError,
    selection,
    deferredSearch,
    folder,
    cancelSelection,
    performAction,
    chooseDemo,
    chooseLocal,
    open,
    close,
    selectFolder,
    toggleSidebar,
    togglePhotoMode,
    viewerIndex,
    navigate,
    undo,
    undoAction,
  };
}
