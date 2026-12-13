import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CatalogQueryError,
  type CatalogItem,
  type MockCatalog,
} from "./mock-catalog";
import { useDebouncedValue } from "./use-debounced-value";

export const SEARCH_DEBOUNCE_MS = 220;

export type ScopeStatus = "loading" | "ready" | "error" | "cancelled";
export type PageStatus = "idle" | "loading" | "error";

type SelectionState = { mode: boolean; all: boolean; ids: Set<string> };

export type ScopeSessionOptions = {
  catalog: MockCatalog;
  initialFolderId?: string;
  initialSearch?: string;
  initialSelectionMode?: boolean;
  /** Story-only affordance so reviewers can inspect the unloaded-select-all state immediately. */
  autoSelectAll?: boolean;
};

export function useScopeSession({
  catalog,
  initialFolderId = "field",
  initialSearch = "",
  initialSelectionMode = false,
  autoSelectAll = false,
}: ScopeSessionOptions) {
  const [selected, setSelected] = useState(initialFolderId);
  const [search, setSearch] = useState(initialSearch);
  const appliedQuery = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS);
  const [reloadKey, setReloadKey] = useState(0);
  const [status, setStatus] = useState<ScopeStatus>("loading");
  const [error, setError] = useState("");
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [total, setTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [revision, setRevision] = useState("");
  const [resultScope, setResultScope] = useState<{
    folderId: string;
    query: string;
  } | null>(null);
  const [pageStatus, setPageStatus] = useState<PageStatus>("idle");
  const [pageError, setPageError] = useState("");
  const [pageRequests, setPageRequests] = useState(0);
  const [notice, setNotice] = useState("");
  const [photosOnly, setPhotosOnly] = useState(false);
  const [size, setSize] = useState(192);
  const [selection, setSelection] = useState<SelectionState>({
    mode: initialSelectionMode,
    all: false,
    ids: new Set(),
  });

  const loadRequest = useRef<AbortController | null>(null);
  const pageRequest = useRef<AbortController | null>(null);
  const loadSequence = useRef(0);
  const pageSequence = useRef(0);
  const pageInFlight = useRef(false);
  const autoSelected = useRef(false);
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Timer callbacks (e.g. ImageGrid long-press) capture beginSelection from an
  // older render. Read the committed gate at invocation time so a query/scope
  // change that is already pending cannot start a stale selection.
  const selectionGate = useRef({ status, search, appliedQuery, items });
  selectionGate.current = { status, search, appliedQuery, items };

  const folder = useMemo(
    () => catalog.folders.find((entry) => entry.id === selected),
    [catalog.folders, selected],
  );

  const setNoticeMessage = useCallback((message: string) => {
    setNotice(message);
    if (noticeTimer.current) clearTimeout(noticeTimer.current);
    noticeTimer.current = setTimeout(() => setNotice(""), 4200);
  }, []);

  useEffect(
    () => () => {
      loadRequest.current?.abort();
      pageRequest.current?.abort();
      if (noticeTimer.current) clearTimeout(noticeTimer.current);
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    loadRequest.current?.abort();
    pageRequest.current?.abort();
    loadRequest.current = controller;
    pageSequence.current += 1;
    pageInFlight.current = false;
    const requestId = ++loadSequence.current;

    setStatus("loading");
    setResultScope(null);
    setError("");
    setItems([]);
    setTotal(0);
    setNextCursor(null);
    setRevision("");
    setPageStatus("idle");
    setPageError("");
    setPageRequests(0);

    async function run() {
      try {
        const page = appliedQuery
          ? await catalog.searchFolder(
              { folderId: selected, query: appliedQuery },
              controller.signal,
            )
          : await catalog.browseFolder({ folderId: selected }, controller.signal);
        if (controller.signal.aborted || requestId !== loadSequence.current)
          return;
        setItems(page.items);
        setTotal(page.total);
        setNextCursor(page.nextCursor);
        setRevision(page.revision);
        setResultScope({ folderId: selected, query: appliedQuery });
        setStatus("ready");
      } catch (caught) {
        if (controller.signal.aborted || requestId !== loadSequence.current)
          return;
        setResultScope({ folderId: selected, query: appliedQuery });
        setStatus("error");
        setError(
          caught instanceof CatalogQueryError
            ? caught.message
            : "The catalog could not be read. Try again.",
        );
      }
    }

    void run();
    return () => controller.abort();
  }, [catalog, selected, appliedQuery, reloadKey]);

  useEffect(() => {
    if (!autoSelectAll || autoSelected.current) return;
    if (status !== "ready" || total === 0) return;
    autoSelected.current = true;
    setSelection({ mode: true, all: true, ids: new Set() });
  }, [autoSelectAll, status, total]);

  function selectFolder(id: string) {
    if (selection.mode || id === selected) return;
    setSelected(id);
  }

  function changeSearch(value: string) {
    if (selection.mode) return;
    setSearch(value);
  }

  function retryLoad() {
    setReloadKey((key) => key + 1);
  }

  function cancelLoad() {
    loadSequence.current += 1;
    loadRequest.current?.abort();
    setStatus("cancelled");
    setNoticeMessage("Read cancelled.");
  }

  /**
   * Loads the next cursor page. Scroll auto-loading calls this without force, so
   * a failed page waits for the explicit Retry action. `force` is used only by
   * that Retry button. A ref guarantees one in-flight page request even when
   * scroll events fire before React commits the loading state.
   */
  async function loadMore(force = false) {
    if (pageInFlight.current) return;
    if (!nextCursor) return;
    if (!force && pageStatus !== "idle") return;
    pageInFlight.current = true;
    setPageRequests((count) => count + 1);
    const controller = new AbortController();
    pageRequest.current?.abort();
    pageRequest.current = controller;
    const requestId = ++pageSequence.current;
    setPageStatus("loading");
    setPageError("");
    try {
      const page = appliedQuery
        ? await catalog.searchFolder(
            { folderId: selected, query: appliedQuery, cursor: nextCursor },
            controller.signal,
          )
        : await catalog.browseFolder(
            { folderId: selected, cursor: nextCursor },
            controller.signal,
          );
      if (controller.signal.aborted || requestId !== pageSequence.current)
        return;
      if (page.revision !== revision) {
        setPageStatus("idle");
        setNoticeMessage(
          "Library changed. Results refreshed.",
        );
        setReloadKey((key) => key + 1);
        return;
      }
      setItems((previous) => {
        const seen = new Set(previous.map((item) => item.id));
        const next = [...previous];
        for (const item of page.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            next.push(item);
          }
        }
        return next;
      });
      setTotal(page.total);
      setNextCursor(page.nextCursor);
      setPageStatus("idle");
    } catch (caught) {
      if (controller.signal.aborted || requestId !== pageSequence.current)
        return;
      setPageStatus("error");
      setPageError(
        caught instanceof CatalogQueryError
          ? caught.message
          : "The next page could not be loaded.",
      );
    } finally {
      if (pageRequest.current === controller) pageInFlight.current = false;
    }
  }

  const isSelected = useCallback(
    (id: string) =>
      selection.all ? !selection.ids.has(id) : selection.ids.has(id),
    [selection],
  );

  function toggle(id: string) {
    setSelection((old) => {
      const ids = new Set(old.ids);
      if (ids.has(id)) ids.delete(id);
      else ids.add(id);
      return { ...old, ids };
    });
  }

  function beginSelection(id?: string) {
    const gate = selectionGate.current;
    if (gate.status !== "ready" || gate.search.trim() !== gate.appliedQuery)
      return;
    if (id && !gate.items.some((item) => item.id === id)) return;
    autoSelected.current = true;
    setSelection({ mode: true, all: false, ids: new Set(id ? [id] : []) });
  }

  function cancelSelection() {
    setSelection({ mode: false, all: false, ids: new Set() });
  }

  function selectAll() {
    setSelection({ mode: true, all: true, ids: new Set() });
  }

  function invertSelection() {
    setSelection((old) =>
      old.all
        ? { mode: true, all: false, ids: new Set() }
        : { mode: true, all: true, ids: new Set(old.ids) },
    );
  }

  function clearSelection() {
    setSelection({ mode: true, all: false, ids: new Set() });
  }

  const selectionCount = selection.all
    ? Math.max(0, total - selection.ids.size)
    : selection.ids.size;

  const searchPending = search.trim() !== appliedQuery;
  const subfolderCount = Math.max(
    0,
    (folder?.descendantImageCount ?? 0) - (folder?.directImageCount ?? 0),
  );
  const firstChildWithImages = catalog.folders.find(
    (entry) =>
      entry.parentId === selected &&
      (entry.descendantImageCount > 0 || entry.directImageCount > 0),
  );

  return {
    catalog,
    selected,
    folder,
    search,
    appliedQuery,
    resultScope,
    setSearch: changeSearch,
    searchPending,
    status,
    error,
    items,
    total,
    nextCursor,
    pageStatus,
    pageError,
    pageRequests,
    notice,
    setNoticeMessage,
    photosOnly,
    setPhotosOnly,
    size,
    setSize,
    selectionMode: selection.mode,
    selectionCount,
    isSelected,
    toggle,
    beginSelection,
    cancelSelection,
    selectAll,
    invertSelection,
    clearSelection,
    selectFolder,
    retryLoad,
    cancelLoad,
    loadMore,
    subfolderCount,
    firstChildWithImages,
  };
}

export type ScopeSession = ReturnType<typeof useScopeSession>;
