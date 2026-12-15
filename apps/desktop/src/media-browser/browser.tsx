import { useTheme } from "../use-theme";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  FolderPlus,
  FolderOpen,
  AlertCircle,
  X,
  Images,
  LayoutGrid,
  PanelLeftOpen,
  CheckSquare,
} from "lucide-react";
import { Button } from "@pixierge/ui";
import { HeaderSearch, NotificationBell, ThemeToggle } from "@pixierge/ui";
import { FolderSidebar } from "./components/folder-sidebar";
import { GridViewControls, PhotoModeToggle } from "@pixierge/ui";
import { BrowserToolbar } from "./components/browser-toolbar";
import { FolderBreadcrumbs } from "./components/folder-breadcrumbs";
import { ImageGrid } from "./components/image-grid";
import { FolderSwitcher } from "./components/folder-switcher";
import { FolderTiles, FOLDER_TILE_LIMIT } from "./components/folder-tiles";
import { SearchResults } from "./components/search-results";
import {
  SelectionHeader,
  SelectionActions,
  SessionActionDialog,
} from "./components/selection-controls";
import {
  useBrowserSession,
  type BrowserSessionOptions,
} from "./use-browser-session";
import { useCatalogSession } from "./use-catalog-session";
import type {
  CatalogController,
  ReplacementPrompt,
  ScanStatus,
} from "./use-catalog-session";
import { indexFolders, type MediaFolder, type MediaItem } from "./model";
import { catalog as catalogBridge } from "./tauri-transport";
const ImageViewer = lazy(() =>
  import("./components/image-viewer").then((module) => ({
    default: module.ImageViewer,
  })),
);

/** Progress copy uses the counters the engine reported and never a total. */
function scanMessage(scan: ScanStatus): string {
  switch (scan.state) {
    case "running":
      return `Importing… ${scan.itemsAdded.toLocaleString()} images found so far.`;
    case "cancelling":
      return `Cancelling… ${scan.itemsAdded.toLocaleString()} images kept.`;
    case "interrupted":
      return `Import was interrupted. ${scan.itemsAdded.toLocaleString()} images are saved.`;
    case "cancelled":
      return `Import cancelled. ${scan.itemsAdded.toLocaleString()} images kept.`;
    case "failed":
      return scan.unfinalized
        ? "The import stopped before it could be saved. Retry to finish it."
        : `Import failed. ${scan.itemsAdded.toLocaleString()} images are saved.`;
    case "partial":
      return `Import finished with skips. ${scan.itemsAdded.toLocaleString()} images added.`;
    default:
      return `Import finished. ${scan.itemsAdded.toLocaleString()} images added.`;
  }
}

/** The reason a partial or failed run keeps beside its banner. */
function scanDetail(scan: ScanStatus): string | null {
  if (scan.state === "partial" && scan.partialReasons?.length) {
    return `Skipped: ${scan.partialReasons.join("; ")}.`;
  }
  if (scan.state === "failed" && scan.unfinalized) {
    return "The saved import will show as interrupted after reopening Pixierge.";
  }
  if (scan.state === "failed" && scan.reason) return scan.reason;
  return null;
}

function SearchScopeLine({
  controller,
  folderName,
}: {
  controller: CatalogController;
  folderName: string;
}) {
  if (!controller.searchActive) return null;
  const applied = controller.appliedSearch.trim();
  const responseCurrent =
    Boolean(applied) &&
    controller.searchApplied?.folderId === controller.selected &&
    controller.searchApplied?.raw === applied;
  const searching =
    controller.searchPending ||
    (Boolean(applied) &&
      (controller.searchStatus === "loading" ||
        ((controller.searchStatus === "ready" ||
          controller.searchStatus === "error") &&
          !responseCurrent &&
          !controller.searchQueryError)));
  const failed =
    Boolean(controller.searchQueryError) ||
    (controller.searchStatus === "error" && responseCurrent);
  return (
    <div
      className="catalog-search-scope"
      data-testid="search-scope"
      data-result-scope={
        controller.searchApplied
          ? `${controller.searchApplied.folderId}:${controller.searchApplied.raw}`
          : ""
      }
    >
      {searching ? (
        <>
          Searching filenames in <strong>{folderName}</strong> and its
          subfolders…
        </>
      ) : failed ? (
        <>
          Search failed in <strong>{folderName}</strong> and its subfolders.
        </>
      ) : controller.searchStatus === "ready" && responseCurrent ? (
        <>
          Filename search in <strong>{folderName}</strong> and its subfolders ·{" "}
          <span className="search-count">
            {(controller.searchTotal ?? 0).toLocaleString()}{" "}
            {(controller.searchTotal ?? 0) === 1 ? "match" : "matches"}
          </span>
        </>
      ) : null}
    </div>
  );
}

function SearchPageFooter({ controller }: { controller: CatalogController }) {
  if (!controller.searchItems.length) return null;
  if (controller.searchPageStatus === "error") {
    return (
      <div className="search-page-footer is-error" role="alert">
        <span>{controller.searchPageError}</span>
        <Button variant="ghost" onClick={controller.retrySearchPage}>
          Retry
        </Button>
      </div>
    );
  }
  if (controller.searchPageStatus === "loading") {
    return (
      <div className="search-page-footer" role="status">
        <span className="spinner" aria-hidden="true" />
        <span>Loading more…</span>
      </div>
    );
  }
  if (!controller.searchNextCursor && !controller.searchPreviousCursor)
    return null;
  return (
    <div className="search-page-footer">
      {controller.searchPreviousCursor && (
        <Button
          variant="ghost"
          onClick={() => void controller.loadPreviousSearch()}
        >
          Load earlier
        </Button>
      )}
      {controller.searchNextCursor && (
        <Button
          variant="ghost"
          onClick={() => void controller.loadMoreSearch(false)}
        >
          Load more
        </Button>
      )}
      <span className="sr-only">
        More results load automatically when you scroll.
      </span>
    </div>
  );
}

/**
 * One in-memory expansion set for both folder surfaces, owned by the session
 * rather than by an individual tree. Roots seed once when the first records
 * arrive and the selected folder's ancestors open when the selection changes;
 * a branch the user collapsed stays collapsed across popup remounts, breakpoint
 * changes and arriving folder pages. Nothing is persisted.
 */
function useFolderExpansion(
  folders: MediaFolder[],
  selected: string,
  initialExpandedIds: string[] = [],
) {
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const index = useMemo(() => indexFolders(folders), [folders]);
  const seeded = useRef(false);
  const previousSelection = useRef<string | null>(null);
  const initialIds = useRef(initialExpandedIds);
  useEffect(() => {
    const selectionChanged = previousSelection.current !== selected;
    const needsSeed =
      !seeded.current &&
      (index.roots.length > 0 || initialIds.current.length > 0);
    if (!needsSeed && !selectionChanged) return;
    const additions = new Set<string>();
    if (needsSeed) {
      seeded.current = true;
      for (const id of initialIds.current) additions.add(id);
      for (const root of index.roots) additions.add(root.id);
    }
    if (selectionChanged) previousSelection.current = selected;
    if (selectionChanged && selected) {
      let folder = index.byId.get(selected);
      const visited = new Set<string>();
      while (folder?.parentId && !visited.has(folder.id)) {
        visited.add(folder.id);
        additions.add(folder.parentId);
        folder = index.byId.get(folder.parentId);
      }
    }
    if (!additions.size) return;
    setExpanded((current) => {
      const next = new Set(current);
      let added = false;
      for (const id of additions) {
        if (!next.has(id)) {
          next.add(id);
          added = true;
        }
      }
      return added ? next : current;
    });
  }, [index, selected]);
  return [expanded, setExpanded] as const;
}

function ReplacementDialog({
  prompt,
  busy,
  onConfirm,
  onDismiss,
}: {
  prompt: ReplacementPrompt | null;
  busy: boolean;
  onConfirm: () => Promise<void>;
  onDismiss: () => void;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (prompt) ref.current?.showModal();
    else ref.current?.close();
  }, [prompt]);
  return (
    <dialog
      ref={ref}
      className="folder-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        else onDismiss();
      }}
    >
      <div className="dialog-heading">
        <h2 id={titleId}>Replace this library?</h2>
      </div>
      <p>{prompt?.message}</p>
      <p>
        A different folder is now at this location. Your existing images stay
        listed until you import again.
      </p>
      <div className="dialog-actions">
        <Button disabled={busy} onClick={onDismiss}>
          Keep current
        </Button>
        <Button
          variant="primary"
          loading={busy}
          onClick={() => void onConfirm()}
        >
          Use this folder
        </Button>
      </div>
    </dialog>
  );
}
export function MediaBrowserSession({
  theme: initialTheme = "dark",
  persistTheme = false,
  catalog: catalogEnabled = false,
  ...options
}: BrowserSessionOptions & {
  theme?: "dark" | "light";
  persistTheme?: boolean;
  /** Durable-library mode. The web harness keeps the local-file flow. */
  catalog?: boolean;
}) {
  const { theme, toggleTheme } = useTheme(initialTheme, persistTheme);
  const catalogController = useCatalogSession(catalogEnabled, catalogBridge);
  const sidebarId = useId(),
    folderTitleId = useId();
  const {
    items,
    cancelRead,
    retryRead,
    beginAction,
    closeAction,
    library,
    state,
    error,
    selected,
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
    previewCache,
    totalItems,
  } = useBrowserSession(
    options,
    catalogEnabled ? catalogController : undefined,
  );
  const addFolder = catalogEnabled
    ? () => void catalogController.addFolder()
    : () => picker.current?.showModal();
  // One in-memory expansion set for both folder surfaces: the desktop sidebar
  // and the compact switcher stay in step, and nothing is persisted. The
  // durable library names the home folder by its catalog id; the local
  // harness keeps its fixture id.
  const [expandedFolders, setExpandedFolders] = useFolderExpansion(
    library.folders,
    selected,
    options.initialExpandedFolders,
  );
  const homeFolderId = catalogEnabled
    ? (catalogController.root?.rootFolderId ?? "")
    : "field";
  const goHome = () => {
    if (homeFolderId) selectFolder(homeFolderId);
  };
  const loadFull = useCallback(
    (entry: MediaItem) =>
      previewCache
        ? previewCache.acquireFull({
            id: entry.previewId ?? entry.id,
            extension: entry.extension,
          })
        : {
            promise: Promise.reject(new Error("Preview cache unavailable.")),
            release: () => {},
          },
    [previewCache],
  );
  const retryButton = useRef<HTMLButtonElement>(null);
  const previousScanState = useRef<string | null>(null);
  // Distinct from an empty folder: a finished import that skipped every file
  // because none had a supported extension, using the approved diagnostics.
  const noSupportedImages = Boolean(
    catalogEnabled &&
    catalogController.scan?.state === "completed" &&
    catalogController.scan.itemsAdded === 0 &&
    (catalogController.scan.unsupportedFiles ?? 0) > 0,
  );
  const childFolders = library.folders
    .filter((entry) => entry.parentId === folder?.id)
    .sort((left, right) => left.name.localeCompare(right.name));
  // A folder whose photos live in its subfolders is not empty: offer the
  // direct path into them instead of the no-images/add-source copy.
  const childrenOnly = Boolean(
    catalogEnabled &&
    folder &&
    !search.trim() &&
    items.length === 0 &&
    ((folder.childCount ?? 0) > 0 || childFolders.length > 0),
  );
  useEffect(() => {
    if (!catalogEnabled) return;
    const state = catalogController.scan?.state ?? null;
    const prior = previousScanState.current;
    previousScanState.current = state;
    if (
      prior &&
      ["running", "cancelling"].includes(prior) &&
      state &&
      ["cancelled", "failed", "partial", "completed"].includes(state)
    ) {
      // The control the user pressed may have been replaced by the terminal
      // row; keep focus on the row's next action instead of the document.
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (
          !active ||
          active === document.body ||
          !(active as HTMLElement).isConnected
        )
          retryButton.current?.focus();
      });
    }
  }, [catalogEnabled, catalogController.scan?.state]);
  function retryCatalogImport() {
    void catalogController.retryImport();
    // The import row replaces its own control; return focus to the grid the
    // import is updating.
    requestAnimationFrame(() =>
      browserRoot.current?.querySelector<HTMLElement>(".grid-scroll")?.focus(),
    );
  }
  const restoreFolders = sidebarCollapsed ? (
    <Button
      className="sidebar-restore"
      size="icon"
      variant="ghost"
      aria-label="Expand folders"
      title="Expand folders"
      aria-controls={sidebarId}
      aria-expanded={false}
      onClick={toggleSidebar}
    >
      <PanelLeftOpen size={20} />
    </Button>
  ) : null;
  const feedback = (
    <div className="notice" role="status">
      {notice}
      {notice && undo && <button onClick={undoAction}>Undo</button>}
    </div>
  );
  const headerCount = catalogEnabled
    ? catalogController.searchActive
      ? (catalogController.searchTotal ?? 0)
      : totalItems
    : items.length;
  const showFolderStrip =
    state === "ready" &&
    !selection.mode &&
    childFolders.length > 0 &&
    !deferredSearch.trim() &&
    !(catalogEnabled && catalogController.searchActive) &&
    (!catalogEnabled ||
      (catalogController.phase !== "recoveryRequired" &&
        catalogController.phase !== "unavailable"));
  const searchFolderName = folder?.name || "this folder";
  const searchAppliedText = catalogController.appliedSearch.trim();
  const searchResponseCurrent =
    Boolean(searchAppliedText) &&
    catalogController.searchApplied?.folderId === selected &&
    catalogController.searchApplied?.raw === searchAppliedText;
  const searchAnnouncement = !catalogEnabled
    ? ""
    : selection.mode
      ? ""
      : catalogController.searchFeedback
        ? catalogController.searchFeedback
        : catalogController.searchPending ||
            (Boolean(searchAppliedText) &&
              (catalogController.searchStatus === "loading" ||
                ((catalogController.searchStatus === "ready" ||
                  catalogController.searchStatus === "error") &&
                  !searchResponseCurrent &&
                  !catalogController.searchQueryError)))
          ? `Searching filenames in ${searchFolderName} and its subfolders.`
          : Boolean(searchAppliedText) &&
              catalogController.searchStatus === "ready" &&
              searchResponseCurrent
            ? `${(catalogController.searchTotal ?? 0).toLocaleString()} ${
                (catalogController.searchTotal ?? 0) === 1 ? "match" : "matches"
              } for ${searchAppliedText} in ${searchFolderName} and its subfolders.`
            : Boolean(searchAppliedText) &&
                catalogController.searchStatus === "error" &&
                searchResponseCurrent
              ? `Search failed in ${searchFolderName} and its subfolders.`
              : "";
  const lastSearchFocus = useRef(0);
  useEffect(() => {
    if (!catalogEnabled) return;
    const request = catalogController.searchFocusRequest;
    if (!request || request === lastSearchFocus.current) return;
    lastSearchFocus.current = request;
    browserRoot.current
      ?.querySelector<HTMLInputElement>(".header-search input")
      ?.focus();
  }, [catalogEnabled, catalogController.searchFocusRequest, browserRoot]);
  return (
    <div
      ref={browserRoot}
      className={`pixierge${selection.mode ? " selection-mode" : ""}`}
      data-theme={theme}
      onKeyDown={(e) => {
        if (
          e.key === "Escape" &&
          selection.mode &&
          !action &&
          !e.defaultPrevented
        ) {
          e.preventDefault();
          cancelSelection();
        }
      }}
    >
      <div className="app-content" inert={viewerIndex !== null || undefined}>
        <header className="app-header">
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              goHome();
            }}
            aria-label="Pixierge home"
          >
            <img src="/logo.png" alt="" />
            <span>PIXIERGE</span>
          </a>
          <HeaderSearch
            value={search}
            onChange={(value) => {
              setSearch(value);
              setRestoreId(null);
            }}
            disabled={
              selection.mode || (!catalogEnabled && state === "loading")
            }
            busy={
              catalogEnabled
                ? catalogController.searchBusy
                : search !== deferredSearch
            }
          />
          <div className="header-actions">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <NotificationBell />
          </div>
        </header>
        {catalogEnabled && (
          <div
            className="sr-only"
            role="status"
            aria-live="polite"
            data-testid="search-announcement"
          >
            {searchAnnouncement}
          </div>
        )}
        {catalogEnabled && !selection.mode && (
          <SearchScopeLine
            controller={catalogController}
            folderName={searchFolderName}
          />
        )}
        <div className="app-body">
          <FolderSidebar
            id={sidebarId}
            initialExpandedIds={options.initialExpandedFolders}
            collapsed={sidebarCollapsed}
            onCollapse={toggleSidebar}
            folders={library.folders}
            expandedFolders={expandedFolders}
            onExpandedChange={setExpandedFolders}
            selected={selected}
            onSelect={selectFolder}
            onExpand={(id) => void catalogController.expandFolder(id)}
            onLoadMore={(id) => void catalogController.loadMoreFolders(id)}
            moreFolders={catalogController.folderCursors}
            onAdd={addFolder}
            busy={state === "loading" || selection.mode}
          />
          <main className="browser-main">
            {selection.mode ? (
              <SelectionHeader
                count={selection.count}
                name={folder?.name || "Media"}
                total={items.length}
                busy={actionBusy}
                onCancel={cancelSelection}
                onSelectAll={selection.selectAll}
                viewTools={
                  <>
                    {restoreFolders}
                    <GridViewControls
                      photosOnly={photosOnly}
                      onToggle={togglePhotoMode}
                      size={size}
                      onSize={setSize}
                    />
                  </>
                }
              />
            ) : (
              <>
                <div className="mobile-browser-toolbar">
                  <FolderSwitcher
                    initialExpandedIds={options.initialExpandedFolders}
                    folders={library.folders}
                    homeId={homeFolderId}
                    expandedFolders={expandedFolders}
                    onExpandedChange={setExpandedFolders}
                    selected={selected}
                    name={folder?.name || "Media"}
                    count={headerCount}
                    busy={state === "loading"}
                    onSelect={selectFolder}
                    onExpand={(id) => void catalogController.expandFolder(id)}
                    onLoadMore={(id) =>
                      void catalogController.loadMoreFolders(id)
                    }
                    moreFolders={catalogController.folderCursors}
                    onAdd={addFolder}
                  />
                  <div className="mobile-toolbar-actions">
                    <Button
                      className="select-start"
                      variant="ghost"
                      aria-label="Select images"
                      disabled={
                        state !== "ready" ||
                        !items.length ||
                        search !== deferredSearch
                      }
                      onClick={() => selection.begin()}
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
                      onToggle={togglePhotoMode}
                    />
                  </div>
                </div>
                <FolderBreadcrumbs
                  folder={folder}
                  folders={library.folders}
                  onSelect={selectFolder}
                />
                <div className="desktop-browser-toolbar">
                  <BrowserToolbar
                    leading={restoreFolders}
                    photosOnly={photosOnly}
                    onTogglePhotoMode={togglePhotoMode}
                    name={folder?.name || "Your images"}
                    count={headerCount}
                    size={size}
                    onSize={setSize}
                    onSelect={() => selection.begin()}
                    disabled={
                      state !== "ready" ||
                      !items.length ||
                      search !== deferredSearch
                    }
                  />
                </div>
              </>
            )}
            {catalogEnabled &&
              !selection.mode &&
              catalogController.searchReturn &&
              !search.trim() && (
                <div className="back-to-search">
                  <Button
                    variant="ghost"
                    onClick={() => catalogController.returnToSearch()}
                  >
                    <span aria-hidden="true">←</span> Back to search
                  </Button>
                </div>
              )}
            {showFolderStrip && (
              <div
                className="folder-strip"
                role="group"
                aria-label={`Subfolders in ${folder?.name ?? "this folder"}`}
              >
                <FolderTiles folders={childFolders} onOpen={selectFolder} />
                {childFolders.length > FOLDER_TILE_LIMIT && (
                  <span className="supported-types">
                    Showing the first {FOLDER_TILE_LIMIT} subfolders. Open the
                    sidebar for the rest.
                  </span>
                )}
              </div>
            )}
            {catalogEnabled &&
            (catalogController.phase === "recoveryRequired" ||
              catalogController.phase === "unavailable") ? (
              <div className="state-panel" role="alert">
                <AlertCircle size={32} />
                <h2>
                  {catalogController.phase === "recoveryRequired"
                    ? catalogController.canRebuildStore
                      ? "The library store is damaged"
                      : "This library needs a newer Pixierge"
                    : "The library store can’t be opened"}
                </h2>
                <p>{catalogController.error}</p>
                {catalogController.phase === "recoveryRequired" ? (
                  catalogController.canRebuildStore ? (
                    <>
                      <div className="state-actions">
                        <Button
                          variant="primary"
                          loading={catalogController.busy}
                          onClick={() => void catalogController.rebuild()}
                        >
                          Start a new library
                        </Button>
                      </div>
                      <p className="supported-types">
                        The damaged file is kept beside the new one.
                      </p>
                    </>
                  ) : (
                    <p className="supported-types">
                      Update Pixierge to open it. Your existing library stays
                      unchanged.
                    </p>
                  )
                ) : (
                  <>
                    <div className="state-actions">
                      <Button
                        onClick={() => void catalogController.retryStartup()}
                      >
                        Try again
                      </Button>
                    </div>
                    <p className="supported-types">
                      If this persists, fix the folder permissions and reopen
                      Pixierge.
                    </p>
                  </>
                )}
              </div>
            ) : catalogEnabled && catalogController.searchActive ? (
              catalogController.searchRestoring &&
              catalogController.searchStatus !== "error" &&
              catalogController.searchPageStatus !== "error" ? (
                <div className="state-panel" role="status" aria-live="polite">
                  <span className="spinner large" aria-hidden="true" />
                  <h2>Restoring search results</h2>
                  <p>Finding this photo in the refreshed results.</p>
                </div>
              ) : catalogController.searchStatus === "error" &&
                catalogController.searchItems.length === 0 ? (
                <div className="state-panel" role="alert">
                  <AlertCircle size={32} aria-hidden="true" />
                  <h2>Couldn’t search this folder</h2>
                  <p>
                    {catalogController.searchError ||
                      "The search could not be completed. Try again."}
                  </p>
                  <div className="state-actions">
                    {catalogController.searchErrorCode !==
                      "INVALID_REQUEST" && (
                      <Button onClick={catalogController.retrySearch}>
                        Try again
                      </Button>
                    )}
                    <Button onClick={() => setSearch("")}>Clear search</Button>
                  </div>
                </div>
              ) : catalogController.searchItems.length > 0 ? (
                <>
                  {catalogController.searchQueryError && (
                    <div className="catalog-banner" role="alert">
                      <p>{catalogController.searchQueryError}</p>
                    </div>
                  )}
                  <SearchResults
                    items={catalogController.searchItems}
                    trails={catalogController.searchTrails}
                    previewCache={previewCache}
                    photosOnly={photosOnly}
                    onOpen={open}
                    onOpenTrail={(item, folderId, destination) =>
                      catalogController.openSearchResultFolder(
                        folderId,
                        item.id,
                        destination,
                      )
                    }
                    focusItemId={catalogController.searchFocusItemId}
                    onFocusItem={catalogController.acknowledgeSearchFocus}
                    onNearEnd={() => {
                      if (
                        !catalogController.searchNextCursor ||
                        catalogController.searchPageStatus !== "idle" ||
                        catalogController.searchStalePaused
                      )
                        return;
                      void catalogController.loadMoreSearch(false);
                    }}
                    stalePaused={catalogController.searchStalePaused}
                  />
                  <SearchPageFooter controller={catalogController} />
                </>
              ) : catalogController.searchStatus === "loading" ||
                catalogController.searchPending ? (
                <div className="state-panel" role="status" aria-live="polite">
                  <span className="spinner large" aria-hidden="true" />
                  <h2>Searching filenames</h2>
                  <p>Looking in {searchFolderName} and its subfolders.</p>
                </div>
              ) : catalogController.searchStatus === "ready" ? (
                <div className="state-panel" role="status" aria-live="polite">
                  <Images size={32} aria-hidden="true" />
                  <h2>No matching images</h2>
                  <p>
                    No filenames in {searchFolderName} or its subfolders match “
                    {catalogController.appliedSearch.trim() || search.trim()}”.
                  </p>
                  <Button onClick={() => setSearch("")}>Clear search</Button>
                </div>
              ) : null
            ) : state === "ready" && items.length > 0 ? (
              <>
                <ImageGrid
                  key={`${selected}:${deferredSearch.trim().toLocaleLowerCase()}`}
                  items={items}
                  size={size}
                  photosOnly={photosOnly}
                  previewCache={previewCache}
                  onOpen={open}
                  restoreId={catalogController.revealFocusId ?? restoreId}
                  onRestoreFocus={catalogController.acknowledgeRevealFocus}
                  selecting={selection.mode}
                  isSelected={selection.isSelected}
                  onToggle={selection.toggle}
                  onBegin={selection.begin}
                />
              </>
            ) : showFolderStrip ? null : (
              <div className="state-panel">
                {state === "loading" ? (
                  <>
                    <span className="spinner large" />
                    <h2>Reading folder</h2>
                    <p>Finding images. Your files stay where they are.</p>
                    <Button onClick={cancelRead}>Cancel</Button>
                  </>
                ) : state === "error" ? (
                  <>
                    <AlertCircle size={32} />
                    <h2>We couldn’t open this folder</h2>
                    <p>{error}</p>
                    <div className="state-actions">
                      <Button onClick={retryRead}>Try again</Button>
                      <Button variant="primary" onClick={addFolder}>
                        Choose another folder
                      </Button>
                    </div>
                  </>
                ) : deferredSearch.trim() ? (
                  <>
                    <Images size={32} />
                    <h2>No matching images</h2>
                    <p>
                      Try a different filename in{" "}
                      {folder?.name || "this folder"}.
                    </p>
                    <Button onClick={() => setSearch("")}>Clear search</Button>
                  </>
                ) : childrenOnly ? (
                  <>
                    <span className="empty-icon">
                      <FolderOpen size={36} />
                    </span>
                    <h2>This folder has subfolders</h2>
                    <p>Choose a subfolder to see its images.</p>
                    <div
                      className={
                        childFolders.length
                          ? "state-actions folder-state-actions"
                          : "state-actions"
                      }
                    >
                      {childFolders.length ? (
                        <FolderTiles
                          folders={childFolders}
                          onOpen={(folderId) =>
                            void catalogController.selectFolder(folderId)
                          }
                        />
                      ) : (
                        <Button
                          onClick={() =>
                            folder &&
                            void catalogController.expandFolder(folder.id)
                          }
                        >
                          Show subfolders
                        </Button>
                      )}
                    </div>
                    {childFolders.length > FOLDER_TILE_LIMIT && (
                      <span className="supported-types">
                        Showing the first {FOLDER_TILE_LIMIT} subfolders. Open
                        the sidebar for the rest.
                      </span>
                    )}
                  </>
                ) : noSupportedImages ? (
                  <>
                    <Images size={32} />
                    <h2>No supported images</h2>
                    <p>
                      This folder has files, but none are image formats Pixierge
                      can open. Add a different folder.
                    </p>
                    <Button variant="primary" onClick={addFolder}>
                      <FolderPlus size={18} />
                      Add a different folder
                    </Button>
                    <span className="supported-types">
                      JPEG · PNG · WebP · GIF · AVIF · BMP · HEIC · TIFF
                    </span>
                  </>
                ) : (
                  <>
                    <span className="empty-icon">
                      <Images size={36} />
                    </span>
                    <h2>
                      {library.folders.length
                        ? "No images in this folder"
                        : "A home for your images"}
                    </h2>
                    <p>
                      {library.folders.length ? (
                        "Choose another folder, add images, or undo your last action."
                      ) : (
                        <>
                          Add a folder to start exploring.
                          <br />
                          Nothing is uploaded, moved or copied.
                        </>
                      )}
                    </p>
                    <Button variant="primary" onClick={addFolder}>
                      <FolderPlus size={18} />
                      {library.folders.length
                        ? "Add a folder"
                        : "Add your first folder"}
                    </Button>
                    <span className="supported-types">
                      JPEG · PNG · WebP · GIF · AVIF · BMP
                    </span>
                  </>
                )}
              </div>
            )}
            {catalogEnabled && catalogController.notice && (
              <div className="catalog-banner" role="status">
                <p>{catalogController.notice}</p>
              </div>
            )}
            {catalogEnabled &&
              catalogController.reveal &&
              (catalogController.reveal.status === "error" ||
                catalogController.reveal.status === "missing" ||
                catalogController.reveal.status === "budget") && (
                <div className="catalog-banner" role="alert">
                  <p>
                    {catalogController.reveal.message ??
                      (catalogController.reveal.status === "missing"
                        ? "That photo is no longer in this folder."
                        : catalogController.reveal.status === "budget"
                          ? "This photo is on a later page than the search can reach."
                          : "The next page couldn’t be loaded. Try again.")}
                  </p>
                  {catalogController.reveal.status === "error" && (
                    <div className="catalog-banner-actions">
                      <Button onClick={catalogController.retryReveal}>
                        Retry
                      </Button>
                    </div>
                  )}
                </div>
              )}
            {catalogEnabled && catalogController.overlap && (
              <div className="catalog-banner" role="status">
                <p>
                  This folder overlaps “{catalogController.overlap.displayName}
                  ”. Choose a different folder, or open the library you already
                  have.
                </p>
                <div className="catalog-banner-actions">
                  <Button onClick={() => void catalogController.openOverlap()}>
                    Open {catalogController.overlap.displayName}
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={catalogController.dismissOverlap}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            )}
            {catalogEnabled && state === "ready" && catalogController.error && (
              <div className="catalog-banner" role="alert">
                <p>{catalogController.error}</p>
                <div className="catalog-banner-actions">
                  <Button onClick={addFolder}>Try again</Button>
                </div>
              </div>
            )}
            {catalogEnabled &&
              state === "ready" &&
              catalogController.recovery && (
                <div className="catalog-banner" role="alert">
                  <p>{catalogController.recovery.message}</p>
                  <div className="catalog-banner-actions">
                    <Button
                      onClick={() => void catalogController.retryRecovery()}
                    >
                      Try again
                    </Button>
                  </div>
                </div>
              )}
            {catalogEnabled &&
              state === "ready" &&
              catalogController.root &&
              catalogController.root.availability !== "available" && (
                <div className="catalog-banner" role="status">
                  <p>
                    This folder is no longer available. Choose it again to
                    restore access.
                  </p>
                  <Button onClick={addFolder}>Choose folder</Button>
                </div>
              )}
            {catalogEnabled && catalogController.scan && (
              <div className="catalog-banner" role="status">
                <p>{scanMessage(catalogController.scan)}</p>
                {scanDetail(catalogController.scan) && (
                  <p className="catalog-detail">
                    {scanDetail(catalogController.scan)}
                  </p>
                )}
                <div className="catalog-banner-actions">
                  {catalogController.scan.state === "running" && (
                    <Button
                      onClick={cancelRead}
                      disabled={catalogController.cancelPending}
                    >
                      Cancel import
                    </Button>
                  )}
                  {["interrupted", "failed", "cancelled", "partial"].includes(
                    catalogController.scan.state,
                  ) && (
                    <Button ref={retryButton} onClick={retryCatalogImport}>
                      Retry
                    </Button>
                  )}
                </div>
              </div>
            )}
            {catalogEnabled &&
              !catalogController.searchActive &&
              totalItems > items.length && (
                <p className="catalog-count" role="status">
                  Showing {items.length.toLocaleString()} of{" "}
                  {totalItems.toLocaleString()} images in this folder.
                </p>
              )}
            {catalogEnabled &&
              !catalogController.searchActive &&
              (catalogController.browsePreviousCursor ||
                catalogController.browseNextCursor) && (
                <div className="search-page-footer">
                  {catalogController.browsePreviousCursor && (
                    <Button
                      variant="ghost"
                      onClick={() =>
                        void catalogController.loadBrowseWindow("previous")
                      }
                    >
                      Load earlier
                    </Button>
                  )}
                  {catalogController.browseNextCursor && (
                    <Button
                      variant="ghost"
                      onClick={() =>
                        void catalogController.loadBrowseWindow("next")
                      }
                    >
                      Load more
                    </Button>
                  )}
                </div>
              )}
            {selection.mode && (
              <SelectionActions
                count={selection.count}
                busy={actionBusy}
                disabled={catalogEnabled}
                note={
                  catalogEnabled
                    ? "File actions aren’t available yet. Your images stay unchanged."
                    : undefined
                }
                onAction={beginAction}
                onInvert={selection.invert}
                onClear={selection.clear}
              />
            )}
          </main>
        </div>
      </div>
      {viewerIndex !== null && (
        <Suspense
          fallback={
            <div className="viewer state-panel" role="status">
              Opening viewer…
            </div>
          }
        >
          <ImageViewer
            items={items}
            index={viewerIndex}
            onNavigate={navigate}
            onClose={close}
            notice={feedback}
            loadFull={catalogEnabled ? loadFull : undefined}
          />
        </Suspense>
      )}
      <dialog
        className="folder-dialog"
        aria-labelledby={folderTitleId}
        ref={picker}
        onClick={(e) => {
          if (e.target === e.currentTarget) picker.current?.close();
        }}
      >
        <div className="dialog-heading">
          <FolderOpen size={24} />
          <Button
            size="icon"
            variant="ghost"
            aria-label="Close folder picker"
            onClick={() => picker.current?.close()}
          >
            <X size={18} />
          </Button>
        </div>
        <h2 id={folderTitleId}>Add a folder</h2>
        <p>
          Browse images directly from your device.
          <br />
          Your originals stay untouched.
        </p>
        <Button variant="primary" onClick={() => fileInput.current?.click()}>
          <FolderPlus size={18} />
          Choose local folder
        </Button>
        {options.adapter && (
          <>
            <div className="dialog-or">or try a sample library</div>
            <Button onClick={chooseDemo}>Use sample library</Button>
          </>
        )}
      </dialog>
      <input
        ref={fileInput}
        hidden
        type="file"
        multiple
        {...({
          webkitdirectory: "",
        } as React.InputHTMLAttributes<HTMLInputElement>)}
        onChange={(e) => {
          chooseLocal(e.target.files);
          e.target.value = "";
        }}
      />
      {catalogEnabled && (
        <ReplacementDialog
          prompt={catalogController.replacement}
          busy={catalogController.busy}
          onConfirm={catalogController.confirmReplacement}
          onDismiss={catalogController.dismissReplacement}
        />
      )}
      {action && (
        <SessionActionDialog
          action={action}
          count={selection.count}
          folders={library.folders}
          busy={actionBusy}
          error={actionError}
          onClose={closeAction}
          onConfirm={performAction}
        />
      )}
      {viewerIndex === null && feedback}
    </div>
  );
}
