import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  CheckSquare,
  ChevronRight,
  Folder,
  FolderOpen,
  Images,
  LayoutGrid,
  PanelLeftOpen,
} from "lucide-react";
import {
  Button,
  GridViewControls,
  HeaderSearch,
  NotificationBell,
  PhotoModeToggle,
  ThemeToggle,
} from "@baseline-ui";
import { useTheme } from "@baseline-theme";
import { FolderSidebar } from "@baseline/components/folder-sidebar";
import { FolderSwitcher } from "@baseline/components/folder-switcher";
import { BrowserToolbar } from "@baseline/components/browser-toolbar";
import { ImageGrid } from "@baseline/components/image-grid";
import { SelectionHeader } from "@baseline/components/selection-controls";
import type { MediaItem } from "@baseline/model";
import {
  createMockCatalog,
  type CatalogFolder,
  type CatalogItem,
} from "./mock-catalog";
import { useScopeSession, type ScopeSession } from "./use-scope-session";
import { PrototypeSelectionActions } from "./prototype-selection-actions";

type SearchReturnPoint = {
  folderId: string;
  query: string;
  itemId: string;
};

export type ScopeBrowserProps = {
  initialFolderId?: string;
  initialSearch?: string;
  initialSelectionMode?: boolean;
  autoSelectAll?: boolean;
  initialTheme?: "dark" | "light";
  latencyMs?: number;
  failFirstLoad?: boolean;
  failFirstPage?: boolean;
  pageSize?: number;
  showResultFolders?: boolean;
};

function thumbnailIndex(id: string) {
  let hash = 0;
  for (const character of id) hash = (hash * 31 + character.charCodeAt(0)) | 0;
  return Math.abs(hash) % 12;
}

function toMediaItem(item: CatalogItem): MediaItem {
  const index = thumbnailIndex(item.id);
  return {
    ...item,
    // Preview transport is out of scope (PX-04). Existing Storybook fixtures stand in.
    thumbnail: `/photos/${index}-thumb.jpg`,
    full: `/photos/${index}-full.jpg`,
  };
}

function focusSelectionControl(root: HTMLDivElement | null) {
  requestAnimationFrame(() =>
    Array.from(root?.querySelectorAll<HTMLButtonElement>(".select-start") || [])
      .find((node) => node.getClientRects().length > 0)
      ?.focus(),
  );
}

function SearchScopeLine({ session }: { session: ScopeSession }) {
  if (!session.search.trim() && !session.appliedQuery) return null;
  const scopeName = session.folder?.name ?? "this folder";
  const responseCurrent =
    session.resultScope?.folderId === session.selected &&
    session.resultScope.query === session.appliedQuery;
  const settled =
    !session.searchPending && session.status === "ready" && responseCurrent;
  const searching =
    session.searchPending ||
    (Boolean(session.appliedQuery) &&
      (session.status === "loading" ||
        ((session.status === "ready" || session.status === "error") &&
          !responseCurrent)));
  return (
    <div
      className="spike-search-scope"
      data-testid="search-scope"
      data-result-scope={
        session.resultScope
          ? `${session.resultScope.folderId}:${session.resultScope.query}`
          : ""
      }
    >
      {searching ? (
        <>
          Searching filenames in <strong>{scopeName}</strong> and its
          subfolders…
        </>
      ) : session.status === "error" && responseCurrent ? (
        <>
          Search failed in <strong>{scopeName}</strong> and its subfolders.
        </>
      ) : settled ? (
        <>
          Filename search in <strong>{scopeName}</strong> and its subfolders ·{" "}
          <span data-testid="scope-count">
            {session.total.toLocaleString()}
          </span>{" "}
          {session.total === 1 ? "match" : "matches"}
        </>
      ) : null}
    </div>
  );
}

function FolderTiles({
  folders,
  onOpen,
}: {
  folders: CatalogFolder[];
  onOpen: (id: string) => void;
}) {
  if (!folders.length) return null;
  return (
    <section className="spike-folder-section" aria-label="Subfolders">
      <ul className="spike-folder-grid">
        {folders.map((child) => (
          <li key={child.id}>
            <button
              type="button"
              className="spike-folder-tile"
              data-testid="folder-tile"
              title={child.name}
              aria-label={`Open ${child.name}, ${child.descendantImageCount.toLocaleString()} ${child.descendantImageCount === 1 ? "image" : "images"}`}
              onClick={() => onOpen(child.id)}
            >
              <Folder size={22} aria-hidden="true" />
              <span>
                <strong>{child.name}</strong>
                <small>
                  {child.descendantImageCount.toLocaleString()}{" "}
                  {child.descendantImageCount === 1 ? "image" : "images"}
                </small>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Breadcrumbs({
  folder,
  folders,
  onSelect,
  resultPath = false,
}: {
  folder: CatalogFolder;
  resultPath?: boolean;
  folders: CatalogFolder[];
  onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null),
    trigger = useRef<HTMLButtonElement>(null),
    firstItem = useRef<HTMLButtonElement>(null),
    popoverId = useId();

  const chain = useMemo(() => {
    const result: CatalogFolder[] = [];
    const visited = new Set<string>();
    let current: CatalogFolder | undefined = folder;
    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      result.unshift(current);
      current = current.parentId
        ? folders.find((entry) => entry.id === current?.parentId)
        : undefined;
    }
    return result;
  }, [folder, folders]);

  const [visibleFolderCount, setVisibleFolderCount] = useState(1);

  useEffect(() => {
    const element = root.current;
    if (!resultPath || !element) return;
    const context = document.createElement("canvas").getContext("2d");
    if (!context) return;

    function measure() {
      if (!element || !context) return;
      const { fontFamily, fontSize } = getComputedStyle(element);
      const widths = chain.map((entry) => {
        context.font = `${entry.id === folder.id ? 600 : 400} ${fontSize} ${fontFamily}`;
        // Allow for button padding and the chevron between segments.
        return Math.ceil(context.measureText(entry.name).width) + 26;
      });
      const available = element.clientWidth;
      if (widths.reduce((total, width) => total + width, 0) - 18 <= available) {
        setVisibleFolderCount(chain.length);
        return;
      }

      let remaining = available - 26 - (widths.at(-1) ?? 0);
      let count = 1;
      for (const width of widths.slice(0, -1).reverse()) {
        if (width > remaining) break;
        remaining -= width;
        count += 1;
      }
      setVisibleFolderCount(count);
    }

    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    void document.fonts.ready.then(() => {
      if (element.isConnected) measure();
    });
    return () => observer.disconnect();
  }, [chain, folder.id, resultPath]);

  const compact = resultPath
    ? visibleFolderCount < chain.length
    : chain.length > 4;
  const hidden = compact
    ? resultPath
      ? chain.slice(0, -visibleFolderCount)
      : chain.slice(1, -2)
    : [];
  const visible = compact
    ? resultPath
      ? [null, ...chain.slice(-visibleFolderCount)]
      : [chain[0], null, ...chain.slice(-2)]
    : chain;

  useEffect(() => {
    if (!open) return;
    firstItem.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function closeAndFocus() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <nav
      className="spike-breadcrumbs"
      aria-label="Folder path"
      ref={root}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          closeAndFocus();
        }
      }}
    >
      <div className="spike-breadcrumb-track">
        {visible.map((item, index) => (
          <span
            className={`spike-breadcrumb-segment${item?.id === folder.id ? " is-current" : ""}`}
            key={item?.id ?? "more"}
          >
            {index > 0 && <ChevronRight size={14} aria-hidden="true" />}
            {item === null ? (
              <span className="spike-breadcrumb-more">
                <Button
                  ref={trigger}
                  className="spike-breadcrumb-ellipsis"
                  size="icon"
                  variant="ghost"
                  aria-label={`Show ${hidden.length} hidden folders`}
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  aria-controls={open ? popoverId : undefined}
                  title={`Show ${hidden.length} hidden folders`}
                  onClick={() => setOpen((value) => !value)}
                >
                  <span aria-hidden="true">…</span>
                </Button>
              </span>
            ) : item.id === folder.id && !resultPath ? (
              <span
                className="spike-breadcrumb-current"
                aria-current="page"
                title={item.name}
              >
                {item.name}
              </span>
            ) : (
              <button
                type="button"
                className={
                  item.id === folder.id
                    ? "spike-breadcrumb-link spike-breadcrumb-current"
                    : "spike-breadcrumb-link"
                }
                title={item.name}
                onClick={() => onSelect(item.id)}
              >
                {item.name}
              </button>
            )}
          </span>
        ))}
      </div>
      {open && (
        <div
          className="spike-breadcrumb-popover"
          id={popoverId}
          role="dialog"
          aria-label="Hidden folders"
        >
          <ul className="spike-breadcrumb-menu">
            {hidden.map((item, index) => (
              <li key={item.id}>
                <button
                  ref={index === 0 ? firstItem : undefined}
                  type="button"
                  title={item.name}
                  onClick={() => {
                    setOpen(false);
                    onSelect(item.id);
                  }}
                >
                  {item.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </nav>
  );
}

function StatePanel({
  session,
  onRetry,
  onNavigate,
}: {
  session: ScopeSession;
  onRetry: () => void;
  onNavigate: (id: string) => void;
}) {
  const { folder, appliedQuery, status, error, total, setSearch, cancelLoad } =
    session;
  const responseCurrent =
    session.resultScope?.folderId === session.selected &&
    session.resultScope.query === session.appliedQuery;
  if (status === "loading" || (status === "error" && !responseCurrent)) {
    return (
      <div className="state-panel" role="status" aria-live="polite">
        <span className="spinner large" />
        <h2>{appliedQuery ? "Searching filenames" : "Reading folder"}</h2>
        <p>
          {appliedQuery
            ? `Looking in ${folder?.name ?? "this folder"} and its subfolders.`
            : "Finding images here."}
        </p>
        <Button onClick={cancelLoad}>Cancel</Button>
      </div>
    );
  }
  if (status === "cancelled") {
    return (
      <div className="state-panel" role="status" aria-live="polite">
        <FolderOpen size={32} />
        <h2>Read cancelled</h2>
        <p>Nothing changed.</p>
        <Button onClick={onRetry}>Try again</Button>
      </div>
    );
  }
  if (status === "error" && responseCurrent) {
    return (
      <div className="state-panel" role="alert" aria-live="assertive">
        <AlertCircle size={32} />
        <h2>
          {appliedQuery
            ? "Couldn’t search this folder"
            : "Couldn’t read this folder"}
        </h2>
        <p>{error}</p>
        <div className="state-actions">
          <Button variant="primary" onClick={onRetry}>
            Try again
          </Button>
          <Button onClick={() => onNavigate("field")}>
            Back to Field notes
          </Button>
        </div>
      </div>
    );
  }
  if (total === 0 && appliedQuery) {
    return (
      <div className="state-panel" role="status" aria-live="polite">
        <Images size={32} />
        <h2>No matching images</h2>
        <p>
          No filenames in {folder?.name ?? "this folder"} or its subfolders
          match “{appliedQuery}”.
        </p>
        <Button variant="primary" onClick={() => setSearch("")}>
          Clear search
        </Button>
      </div>
    );
  }
  if (total === 0) {
    return (
      <div className="state-panel" role="status" aria-live="polite">
        <Images size={32} />
        <h2>Folder is empty</h2>
        <Button onClick={() => onNavigate("field")}>Back to Field notes</Button>
      </div>
    );
  }
  return null;
}

function PageFooter({
  session,
  onLoadMore,
}: {
  session: ScopeSession;
  onLoadMore: (force: boolean) => void;
}) {
  const { items, nextCursor, pageStatus, pageError } = session;
  if (items.length === 0) return null;
  if (pageStatus === "error") {
    return (
      <div className="spike-page-footer spike-page-error" role="alert">
        <span>{pageError}</span>
        <Button variant="ghost" onClick={() => onLoadMore(true)}>
          Retry
        </Button>
      </div>
    );
  }
  if (pageStatus === "loading") {
    return (
      <div className="spike-page-footer" role="status">
        <span className="spinner" aria-hidden="true" />
        <span>Loading more…</span>
      </div>
    );
  }
  if (!nextCursor) return null;
  return (
    <div className="spike-page-footer spike-page-sentinel">
      <Button variant="ghost" onClick={() => onLoadMore(false)}>
        Load more
      </Button>
      <span className="sr-only">
        More results load automatically when you scroll.
      </span>
    </div>
  );
}

function ScopeSessionView({
  catalog,
  initialFolderId,
  initialSearch,
  initialSelectionMode,
  autoSelectAll,
  showResultFolders,
  initialTheme,
}: ScopeBrowserProps & { catalog: ReturnType<typeof createMockCatalog> }) {
  const { theme, toggleTheme } = useTheme(initialTheme ?? "dark", false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [pagingFocusId, setPagingFocusId] = useState<string | null>(null);
  const [photoToReveal, setPhotoToReveal] = useState<string | null>(null);
  const [searchReturn, setSearchReturn] = useState<SearchReturnPoint | null>(
    null,
  );
  const [restoringSearch, setRestoringSearch] =
    useState<SearchReturnPoint | null>(null);
  const session = useScopeSession({
    catalog,
    initialFolderId,
    initialSearch,
    initialSelectionMode,
    autoSelectAll,
  });
  const {
    catalog: activeCatalog,
    selected,
    folder,
    search,
    setSearch,
    appliedQuery,
    resultScope,
    searchPending,
    status,
    pageStatus,
    items,
    total,
    notice,
    setNoticeMessage,
    photosOnly,
    setPhotosOnly,
    size,
    setSize,
    selectionMode,
    selectionCount,
    isSelected,
    toggle,
    beginSelection,
    cancelSelection,
    selectAll,
    selectFolder,
  } = session;
  const root = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef(session.loadMore);
  loadMoreRef.current = session.loadMore;
  const pageIntent = useRef<"load" | "retry" | null>(null);
  const pageStart = useRef(0);
  const mediaItems = useMemo(() => items.map(toMediaItem), [items]);

  useEffect(() => {
    const heading = root.current?.querySelector<HTMLElement>(
      ".browser-toolbar .title-row h1",
    );
    if (heading && folder) {
      heading.title = folder.name;
      heading.tabIndex = -1;
    }
  }, [folder]);

  useEffect(() => {
    root.current
      ?.querySelector(".header-search input")
      ?.setAttribute("aria-describedby", "spike-search-description");
  }, []);

  // Auto-load near the grid bottom. The explicit footer button remains a
  // keyboard fallback. A failed page leaves the alert in place until Retry.
  useEffect(() => {
    if (status !== "ready" || items.length === 0 || !session.nextCursor) return;
    const scroller =
      root.current?.querySelector<HTMLElement>(".grid-scroll") ?? null;
    if (!scroller) return;
    let frame = 0;
    const schedule = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        // A freshly mounted grid can report zero height before its virtual
        // spacer has laid out; treating that as "underfilled" would page
        // eagerly on every normal viewport.
        if (scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return;
        const remaining =
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
        if (remaining <= 480) void loadMoreRef.current();
      });
    };
    const underfilled = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (scroller.clientHeight <= 0 || scroller.scrollHeight <= 0) return;
        if (scroller.scrollHeight <= scroller.clientHeight + 1)
          void loadMoreRef.current();
      });
    };
    let scrollerHeight = Math.max(
      scroller.clientHeight,
      Math.round(scroller.getBoundingClientRect().height),
    );
    let scrollerBaselineValid = scrollerHeight > 0;
    const scrollerResized = () => {
      const height = Math.max(
        scroller.clientHeight,
        Math.round(scroller.getBoundingClientRect().height),
      );
      if (height <= 0) return;
      // A zero/pre-layout setup cannot serve as a baseline; establish it on the
      // first delivery. Otherwise keep the setup measurement through that
      // delivery so a real resize before it is compared, not discarded.
      if (!scrollerBaselineValid) {
        scrollerHeight = height;
        scrollerBaselineValid = height > 0;
        return;
      }
      if (height === scrollerHeight) return;
      scrollerHeight = height;
      if (hasScrolled) schedule();
    };
    const observer = new ResizeObserver(scrollerResized);
    observer.observe(scroller);
    let lastScrollTop = scroller.scrollTop;
    let hasScrolled = false;
    const scrolled = () => {
      const top = scroller.scrollTop;
      if (Math.abs(top - lastScrollTop) < 1) return;
      lastScrollTop = top;
      hasScrolled = true;
      schedule();
    };
    scroller.addEventListener("scroll", scrolled, { passive: true });
    const spacer = scroller.querySelector<HTMLElement>(".grid-spacer");
    let spacerHeight = spacer?.getBoundingClientRect().height ?? 0;
    let spacerBaselineValid = Boolean(spacer && spacerHeight > 0);
    const geometryChanged = () => {
      const height = spacer?.getBoundingClientRect().height ?? 0;
      if (height <= 0) return;
      if (!spacerBaselineValid) {
        spacerHeight = height;
        spacerBaselineValid = height > 0;
        return;
      }
      // Preserve the setup baseline through the first delivery so a shrink
      // before that callback is not discarded. Only re-evaluate on shrink so
      // appended pages cannot trigger an eager fetch chain.
      if (hasScrolled && height < spacerHeight - 1) schedule();
      spacerHeight = height;
    };
    const spacerObserver = spacer ? new ResizeObserver(geometryChanged) : null;
    if (spacer) spacerObserver?.observe(spacer);
    const initial = setTimeout(underfilled, 160);
    return () => {
      clearTimeout(initial);
      observer.disconnect();
      spacerObserver?.disconnect();
      scroller.removeEventListener("scroll", scrolled);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [
    status,
    items.length,
    session.nextCursor,
    selected,
    session.appliedQuery,
  ]);
  const expandedIds = useMemo(() => {
    const ids: string[] = [];
    let current = activeCatalog.folders.find((entry) => entry.id === selected);
    const visited = new Set<string>();
    while (current?.parentId && !visited.has(current.id)) {
      visited.add(current.id);
      ids.push(current.parentId);
      current = activeCatalog.folders.find(
        (entry) => entry.id === current?.parentId,
      );
    }
    return ids;
  }, [activeCatalog.folders, selected]);
  const childFolders = useMemo(
    () =>
      activeCatalog.folders
        .filter((entry) => entry.parentId === selected)
        .sort(
          (a, b) =>
            a.name.localeCompare(b.name, "en", { sensitivity: "base" }) ||
            a.id.localeCompare(b.id),
        ),
    [activeCatalog.folders, selected],
  );
  const showFolderTiles =
    status === "ready" &&
    !session.appliedQuery &&
    !selectionMode &&
    childFolders.length > 0;
  const selectDisabled = status !== "ready" || total === 0 || searchPending;
  const responseCurrent =
    resultScope?.folderId === selected && resultScope.query === appliedQuery;
  const searchSettled = !searchPending && status === "ready" && responseCurrent;
  const searchAnnouncement = selectionMode
    ? ""
    : searchPending ||
        (Boolean(appliedQuery) &&
          (status === "loading" ||
            ((status === "ready" || status === "error") && !responseCurrent)))
      ? `Searching filenames in ${folder?.name ?? "this folder"} and its subfolders.`
      : appliedQuery && status === "ready" && searchSettled
        ? `${total.toLocaleString()} ${total === 1 ? "match" : "matches"} for ${appliedQuery} in ${folder?.name ?? "this folder"} and its subfolders.`
        : appliedQuery && status === "error" && responseCurrent
          ? `Search failed in ${folder?.name ?? "this folder"} and its subfolders.`
          : "";

  const shouldRevealPhoto =
    photoToReveal !== null &&
    !search.trim() &&
    !appliedQuery &&
    status === "ready" &&
    resultScope?.folderId === selected &&
    resultScope.query === "";
  const revealedPhotoId =
    shouldRevealPhoto && items.some((item) => item.id === photoToReveal)
      ? photoToReveal
      : null;

  useEffect(() => {
    if (
      shouldRevealPhoto &&
      !revealedPhotoId &&
      session.nextCursor &&
      pageStatus === "idle"
    )
      void loadMoreRef.current();
  }, [shouldRevealPhoto, revealedPhotoId, session.nextCursor, pageStatus]);

  useEffect(() => {
    if (
      !restoringSearch ||
      status !== "ready" ||
      selected !== restoringSearch.folderId ||
      appliedQuery !== restoringSearch.query.trim() ||
      resultScope?.folderId !== selected ||
      resultScope.query !== appliedQuery
    )
      return;

    const card = root.current?.querySelector<HTMLElement>(
      `[data-search-result-id="${CSS.escape(restoringSearch.itemId)}"]`,
    );
    if (card) {
      card.scrollIntoView({ block: "nearest" });
      card.focus({ preventScroll: true });
      setRestoringSearch(null);
    } else if (!session.nextCursor) {
      root.current
        ?.querySelector<HTMLInputElement>(".header-search input")
        ?.focus();
      setNoticeMessage("This photo is no longer in the search results.");
      setRestoringSearch(null);
    } else if (pageStatus === "idle") {
      void loadMoreRef.current();
    }
  }, [
    restoringSearch,
    status,
    selected,
    appliedQuery,
    resultScope,
    items,
    session.nextCursor,
    pageStatus,
    setNoticeMessage,
  ]);

  function returnToSearch() {
    if (!searchReturn) return;
    setPhotoToReveal(null);
    setRestoringSearch(searchReturn);
    setSearchReturn(null);
    selectFolder(searchReturn.folderId);
    setSearch(searchReturn.query);
    root.current
      ?.querySelector<HTMLInputElement>(".header-search input")
      ?.focus();
  }

  useEffect(() => {
    pageIntent.current = null;
    setPagingFocusId(null);
  }, [selected, appliedQuery]);

  useEffect(() => {
    if (!pagingFocusId) return;
    const timer = setTimeout(() => setPagingFocusId(null), 600);
    return () => clearTimeout(timer);
  }, [pagingFocusId]);

  useEffect(() => {
    if (!pageIntent.current) return;
    if (pageStatus === "loading") return;
    if (pageStatus === "error") {
      root.current
        ?.querySelector<HTMLButtonElement>(".spike-page-error .button")
        ?.focus();
      pageIntent.current = null;
      return;
    }
    const firstAppended = items[pageStart.current];
    pageIntent.current = null;
    if (firstAppended) {
      setPagingFocusId(firstAppended.id);
      const expectedIndex = pageStart.current;
      // ImageGrid scopes the restore to the mounted virtual window. If the
      // node still is not focused, retry that appended tile before falling
      // back to the stable grid region.
      window.setTimeout(() => {
        if (document.activeElement?.classList.contains("image-tile")) return;
        const tile = root.current?.querySelector<HTMLButtonElement>(
          `.image-tile[data-index="${expectedIndex}"]`,
        );
        (
          tile ?? root.current?.querySelector<HTMLElement>(".grid-scroll")
        )?.focus({
          preventScroll: true,
        });
      }, 250);
    } else {
      root.current
        ?.querySelector<HTMLElement>(".grid-scroll")
        ?.focus({ preventScroll: true });
    }
  }, [pageStatus, items.length]);

  useEffect(() => {
    if (selectionMode && sidebarCollapsed) {
      setSidebarCollapsed(false);
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body)
          root.current?.querySelector<HTMLElement>(".image-tile")?.focus();
      });
    }
  }, [selectionMode, sidebarCollapsed]);

  useEffect(() => {
    const button = root.current?.querySelector<HTMLButtonElement>(
      '.sidebar button[aria-label="Collapse folders"]',
    );
    if (!button) return;
    button.disabled = selectionMode;
    button.setAttribute("aria-disabled", String(selectionMode));
    if (selectionMode)
      button.setAttribute("aria-describedby", "spike-collapse-reason");
    else button.removeAttribute("aria-describedby");
  }, [selectionMode, sidebarCollapsed]);

  function focusFolderTarget() {
    requestAnimationFrame(() => {
      const desktop = root.current?.querySelector<HTMLElement>(
        ".browser-toolbar .title-row h1",
      );
      const mobile = root.current?.querySelector<HTMLElement>(
        ".folder-switch-trigger",
      );
      const target =
        desktop && desktop.getClientRects().length > 0 ? desktop : mobile;
      target?.focus();
    });
  }

  function selectFolderWithFocus(id: string) {
    setRestoringSearch(null);
    setPhotoToReveal(null);
    if (id === selected) return;
    selectFolder(id);
    focusFolderTarget();
  }

  function retryAndFocus() {
    session.retryLoad();
    focusFolderTarget();
  }

  function loadPage(force: boolean) {
    pageIntent.current = force ? "retry" : "load";
    pageStart.current = items.length;
    void session.loadMore(force);
  }

  function cancelAndRestoreFocus() {
    cancelSelection();
    focusSelectionControl(root.current);
  }

  function toggleSidebar() {
    if (selectionMode) return;
    const next = !sidebarCollapsed;
    setSidebarCollapsed(next);
    requestAnimationFrame(() => {
      root.current
        ?.querySelector<HTMLButtonElement>(
          next
            ? ".sidebar-restore"
            : '.sidebar button[aria-label="Collapse folders"]',
        )
        ?.focus();
    });
  }

  return (
    <div
      className={`pixierge${selectionMode ? " selection-mode" : ""}`}
      data-theme={theme}
      data-photo-revealed={revealedPhotoId ? "true" : undefined}
      ref={root}
      onKeyDown={(event) => {
        if (
          event.key === "Escape" &&
          selectionMode &&
          !event.defaultPrevented
        ) {
          event.preventDefault();
          cancelAndRestoreFocus();
        }
      }}
    >
      <span id="spike-search-description" className="sr-only">
        Searches filenames in this folder and all of its subfolders.
      </span>
      <span id="spike-collapse-reason" className="sr-only">
        Collapse is unavailable during image selection. Finish selecting to
        collapse folders.
      </span>
      <div
        className="sr-only"
        role="status"
        aria-live="polite"
        data-testid="search-announcement"
      >
        {searchAnnouncement}
      </div>
      <div className="app-content">
        <header className="app-header">
          <a
            className="brand"
            href="#"
            onClick={(event) => {
              event.preventDefault();
              selectFolderWithFocus("field");
            }}
            aria-label="Pixierge home"
          >
            <img src="/logo.png" alt="" />
            <span>PIXIERGE</span>
          </a>
          <HeaderSearch
            value={search}
            onChange={(value) => {
              setRestoringSearch(null);
              setPhotoToReveal(null);
              setSearch(value);
            }}
            disabled={selectionMode}
            busy={status === "loading" || searchPending}
          />
          <div className="header-actions">
            <NotificationBell />
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
          </div>
        </header>
        {!selectionMode && !showResultFolders && (
          <SearchScopeLine session={session} />
        )}
        <div className="app-body">
          <FolderSidebar
            id="spike-folder-sidebar"
            initialExpandedIds={expandedIds}
            folders={activeCatalog.folders.map((entry) => ({
              ...entry,
              // Folder badges show the proposed subtree total; the grid is direct-only.
              count: entry.descendantImageCount,
            }))}
            selected={selected}
            onSelect={selectFolderWithFocus}
            onAdd={() =>
              setNoticeMessage("Adding folders is not in this prototype.")
            }
            busy={status === "loading" || selectionMode}
            collapsed={sidebarCollapsed}
            onCollapse={toggleSidebar}
          />
          <main
            className="browser-main"
            data-loaded={items.length}
            data-total={total}
            data-page-requests={session.pageRequests}
          >
            {selectionMode ? (
              <SelectionHeader
                count={selectionCount}
                name={folder?.name || "Media"}
                total={total}
                busy={false}
                onCancel={cancelAndRestoreFocus}
                onSelectAll={selectAll}
                viewTools={
                  <GridViewControls
                    photosOnly={photosOnly}
                    onToggle={() => setPhotosOnly((value) => !value)}
                    size={size}
                    onSize={setSize}
                  />
                }
              />
            ) : (
              <>
                <div className="mobile-browser-toolbar">
                  <FolderSwitcher
                    initialExpandedIds={expandedIds}
                    folders={activeCatalog.folders.map((entry) => ({
                      ...entry,
                      count: entry.descendantImageCount,
                    }))}
                    selected={selected}
                    name={folder?.name || "Media"}
                    count={total}
                    busy={status === "loading"}
                    onSelect={selectFolderWithFocus}
                    onAdd={() =>
                      setNoticeMessage(
                        "Adding folders is not in this prototype.",
                      )
                    }
                  />
                  <div className="mobile-toolbar-actions">
                    <Button
                      className="select-start"
                      variant="ghost"
                      aria-label="Select images"
                      disabled={selectDisabled}
                      onClick={() => beginSelection()}
                    >
                      <CheckSquare size={19} />
                      <span>Select</span>
                    </Button>
                    <Button
                      size="icon"
                      variant="ghost"
                      aria-label="Change grid density"
                      onClick={() => setSize(size === 192 ? 96 : 192)}
                    >
                      <LayoutGrid size={20} />
                    </Button>
                    <PhotoModeToggle
                      photosOnly={photosOnly}
                      onToggle={() => setPhotosOnly((value) => !value)}
                    />
                  </div>
                </div>
                {folder && (
                  <Breadcrumbs
                    folder={folder}
                    folders={activeCatalog.folders}
                    onSelect={selectFolderWithFocus}
                  />
                )}
                <div className="desktop-browser-toolbar">
                  <BrowserToolbar
                    leading={
                      sidebarCollapsed ? (
                        <Button
                          className="sidebar-restore"
                          size="icon"
                          variant="ghost"
                          aria-label="Expand folders"
                          title="Expand folders"
                          aria-controls="spike-folder-sidebar"
                          aria-expanded={false}
                          onClick={toggleSidebar}
                        >
                          <PanelLeftOpen size={20} />
                        </Button>
                      ) : undefined
                    }
                    photosOnly={photosOnly}
                    onTogglePhotoMode={() => setPhotosOnly((value) => !value)}
                    name={folder?.name || "Your images"}
                    path={folder?.path || "Media"}
                    count={total}
                    size={size}
                    onSize={setSize}
                    onSelect={() => beginSelection()}
                    disabled={selectDisabled}
                  />
                </div>
              </>
            )}
            {searchReturn && !search.trim() && !selectionMode && (
              <div className="spike-back-to-search">
                <Button variant="ghost" onClick={returnToSearch}>
                  ← Back to search
                </Button>
              </div>
            )}
            {showFolderTiles && (
              <FolderTiles
                folders={childFolders}
                onOpen={selectFolderWithFocus}
              />
            )}
            {status === "ready" && items.length > 0 ? (
              <>
                {showResultFolders && appliedQuery && !selectionMode ? (
                  <ul
                    className="spike-path-results"
                    aria-label="Search results"
                  >
                    {mediaItems.map((item) => {
                      const location = activeCatalog.folders.find(
                        (entry) => entry.id === item.folderId,
                      );
                      if (!location) return null;
                      return (
                        <li
                          key={item.id}
                          data-search-result-id={item.id}
                          tabIndex={-1}
                          aria-label={item.name}
                        >
                          <img
                            src={item.thumbnail}
                            alt={photosOnly ? item.name : ""}
                          />
                          {!photosOnly && (
                            <>
                              <strong title={item.name}>{item.name}</strong>
                              <Breadcrumbs
                                folder={location}
                                folders={activeCatalog.folders}
                                resultPath
                                onSelect={(id) => {
                                  setSearchReturn({
                                    folderId: selected,
                                    query: search,
                                    itemId: item.id,
                                  });
                                  setSearch("");
                                  if (id === location.id) {
                                    setPhotoToReveal(item.id);
                                    selectFolder(id);
                                  } else {
                                    selectFolderWithFocus(id);
                                  }
                                }}
                              />
                            </>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                ) : (
                  <ImageGrid
                    key={`${selected}:${session.appliedQuery}`}
                    items={mediaItems}
                    size={size}
                    photosOnly={photosOnly}
                    onOpen={() =>
                      setNoticeMessage("The viewer is not in this prototype.")
                    }
                    restoreId={revealedPhotoId ?? pagingFocusId}
                    selecting={selectionMode}
                    isSelected={isSelected}
                    onToggle={toggle}
                    onBegin={beginSelection}
                  />
                )}
                <PageFooter session={session} onLoadMore={loadPage} />
              </>
            ) : showFolderTiles ? null : (
              <StatePanel
                session={session}
                onRetry={retryAndFocus}
                onNavigate={selectFolderWithFocus}
              />
            )}
            {selectionMode && <PrototypeSelectionActions />}
          </main>
        </div>
      </div>
      <div className="sr-only" data-testid="loaded-ids" aria-hidden="true">
        {items.map((item) => item.id).join(",")}
      </div>
      <div className="notice" role="status" aria-live="polite">
        {notice}
      </div>
    </div>
  );
}

export function ScopeBrowser(props: ScopeBrowserProps) {
  const catalog = useMemo(
    () =>
      createMockCatalog({
        latencyMs: props.latencyMs,
        pageSize: props.pageSize,
        failFirstLoad: props.failFirstLoad,
        failFirstPage: props.failFirstPage,
      }),
    [props.latencyMs, props.pageSize, props.failFirstLoad, props.failFirstPage],
  );
  const seed = JSON.stringify([
    props.initialFolderId,
    props.initialSearch,
    props.initialSelectionMode,
    props.autoSelectAll,
    props.initialTheme,
    props.latencyMs,
    props.failFirstLoad,
    props.failFirstPage,
    props.pageSize,
  ]);
  return <ScopeSessionView key={seed} {...props} catalog={catalog} />;
}
