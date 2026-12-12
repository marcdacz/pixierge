import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  FolderOpen,
  FolderPlus,
  Images,
  PanelLeftOpen,
  RefreshCw,
  X,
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
import { SelectionHeader } from "@baseline/components/selection-controls";
import { useMediaSelection } from "@baseline/use-media-selection";
import { PersistentSelectionActions } from "./persistent-selection-actions";
import { PrototypeGrid } from "./prototype-grid";
import {
  createMockCatalog,
  type CatalogBanner,
  type MockScenario,
} from "./mock-catalog";
import { useCatalogSession } from "./use-catalog-session";

const HOME_PATH = "/Users/marcdacz";
const NEXT_PATH = "/Users/marcdacz/Trips";

export type CatalogShellProps = {
  scenario?: MockScenario;
  latencyMs?: number;
  retryingMs?: number;
  scanTickMs?: number;
  cancelLatencyMs?: number;
  lastViewedSourceId?: string | null;
  initialSelection?: boolean;
  theme?: "dark" | "light";
  autoOpen?: "add" | "overlap" | null;
  failFirstRetry?: boolean;
  /** Press Cancel import shortly after the story mounts. */
  autoCancelMs?: number | null;
};

function CatalogBannerRow({
  banner,
  actionRef,
  actionLoading,
  onAction,
}: {
  banner: CatalogBanner;
  actionRef?: React.Ref<HTMLButtonElement>;
  actionLoading: boolean;
  onAction: (action: string) => void;
}) {
  return (
    <div className="catalog-banner" data-tone={banner.tone} role="status">
      {banner.tone === "warning" ? (
        <AlertCircle size={18} aria-hidden="true" className="catalog-banner-icon" />
      ) : (
        <RefreshCw
          size={16}
          aria-hidden="true"
          className={`catalog-banner-icon${banner.pending ? " catalog-banner-spin" : ""}`}
        />
      )}
      <div className="catalog-banner-text">
        <p className="catalog-banner-title">{banner.title}</p>
        {banner.detail && <p className="catalog-banner-detail">{banner.detail}</p>}
      </div>
      {banner.action && (
        <Button
          ref={actionRef}
          size="small"
          className="catalog-banner-action"
          loading={actionLoading}
          onClick={() => onAction(banner.action as string)}
        >
          {banner.action}
        </Button>
      )}
      {banner.cancel && (
        <Button
          size="small"
          variant="ghost"
          className="catalog-banner-action"
          // aria-disabled keeps focus on the control while a stop is pending.
          aria-disabled={banner.cancel.disabled || undefined}
          onClick={() => {
            const cancel = banner.cancel;
            if (!cancel || cancel.disabled) return;
            onAction(cancel.label);
          }}
        >
          {banner.cancel.label}
        </Button>
      )}
    </div>
  );
}

export function CatalogShell({
  scenario = "twoLibraries",
  latencyMs = 320,
  retryingMs = 900,
  scanTickMs = 2500,
  cancelLatencyMs = 900,
  lastViewedSourceId = null,
  initialSelection = false,
  theme: initialTheme = "dark",
  autoOpen = null,
  failFirstRetry = false,
  autoCancelMs = null,
}: CatalogShellProps) {
  const [adapter] = useState(() =>
    createMockCatalog(scenario, {
      latencyMs,
      retryingMs,
      scanTickMs,
      cancelLatencyMs,
      failFirstRetry,
    }),
  );
  const session = useCatalogSession({ adapter, lastViewedSourceId });
  const { theme, toggleTheme } = useTheme(initialTheme);
  const sidebarId = useId();
  const addTitleId = useId();
  const browserRoot = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const bannerAction = useRef<HTMLButtonElement>(null);
  const wasCancelling = useRef(false);
  const cancelRef = useRef(session.cancelScan);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [size, setSize] = useState(192);
  const [photosOnly, setPhotosOnly] = useState(false);
  const [query, setQuery] = useState("");

  const selection = useMediaSelection(session.items.length);
  const trimmedQuery = query.trim().toLocaleLowerCase();
  const mediaItems = useMemo(
    () =>
      trimmedQuery
        ? session.items.filter((item) =>
            item.name.toLocaleLowerCase().includes(trimmedQuery),
          )
        : session.items,
    [session.items, trimmedQuery],
  );

  useEffect(() => {
    if (!initialSelection || selection.mode || mediaItems.length === 0) return;
    selection.begin(mediaItems[0].id);
    for (const item of mediaItems.slice(1, 3)) selection.toggle(item.id);
  }, [initialSelection, mediaItems, selection]);

  useEffect(() => {
    selection.cancel();
    setQuery("");
  }, [session.selectedFolderId]);

  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    if (session.dialogOpen && !node.open) node.showModal();
    if (!session.dialogOpen && node.open) node.close();
  }, [session.dialogOpen]);

  useEffect(() => {
    if (!autoOpen) return;
    const timer = setTimeout(() => {
      session.openAddDialog();
      if (autoOpen === "overlap") void session.chooseFolder(HOME_PATH);
    }, 80);
    return () => clearTimeout(timer);
    // Runs once per story mount.
  }, []);

  cancelRef.current = session.cancelScan;

  useEffect(() => {
    if (autoCancelMs === null || session.dialogOpen) return;
    const timer = setTimeout(() => void cancelRef.current(), autoCancelMs);
    return () => clearTimeout(timer);
    // Runs once per story mount.
  }, []);

  // The cancel control disables on submit; when the terminal message lands,
  // the row's next action takes focus instead of dropping it to the document.
  useEffect(() => {
    const cancelledNow =
      wasCancelling.current &&
      !session.cancelling &&
      session.activeRoot?.scanState === "cancelled";
    wasCancelling.current = session.cancelling;
    if (!cancelledNow) return;
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) {
        bannerAction.current?.focus();
      }
    });
  }, [session.cancelling, session.activeRoot?.scanState]);

  function focusGrid() {
    requestAnimationFrame(() =>
      browserRoot.current?.querySelector<HTMLElement>(".grid-scroll")?.focus(),
    );
  }

  async function retryImport() {
    await session.retryScan();
    focusGrid();
  }

  function handleBannerAction(action: string) {
    if (action === "Retry import" || action === "Try again") void retryImport();
    else if (action === "Cancel import") void session.cancelScan();
    else session.openAddDialog();
  }

  function toggleSidebar() {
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

  const rootFolderIds = session.roots.map((root) => root.rootFolderId);
  const title = session.folder?.name ?? "Your images";
  const path = session.folder?.path ?? "Media";
  const pending =
    session.phase === "reopening" || session.phase === "recovery";

  return (
    <div
      ref={browserRoot}
      className={`pixierge${selection.mode ? " selection-mode" : ""}`}
      data-theme={theme}
      data-catalog-phase={session.phase}
    >
      <div className="app-content">
        <header className="app-header">
          <a
            className="brand"
            href="#"
            onClick={(event) => {
              event.preventDefault();
              const first = session.roots[0];
              if (first) void session.selectFolder(first.rootFolderId);
            }}
            aria-label="Pixierge home"
          >
            <img src="/logo.png" alt="" />
            <span>PIXIERGE</span>
          </a>
          <HeaderSearch
            value={query}
            onChange={setQuery}
            disabled={selection.mode || pending || session.busy}
            busy={false}
          />
          <div className="header-actions">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <NotificationBell />
          </div>
        </header>
        <div className="app-body">
          <FolderSidebar
            id={sidebarId}
            initialExpandedIds={rootFolderIds}
            collapsed={sidebarCollapsed}
            onCollapse={toggleSidebar}
            folders={session.folders}
            selected={session.selectedFolderId ?? ""}
            onSelect={(id) => void session.selectFolder(id)}
            onAdd={session.openAddDialog}
            busy={session.busy || session.adding || selection.mode}
          />
          <main className="browser-main">
            {selection.mode ? (
              <SelectionHeader
                count={selection.count}
                name={session.folder?.name || "Media"}
                total={mediaItems.length}
                busy={false}
                onCancel={selection.cancel}
                onSelectAll={selection.selectAll}
                viewTools={
                  <>
                    {restoreFolders}
                    <GridViewControls
                      photosOnly={photosOnly}
                      onToggle={() => setPhotosOnly((value) => !value)}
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
                    initialExpandedIds={rootFolderIds}
                    folders={session.folders}
                    selected={session.selectedFolderId ?? ""}
                    name={title}
                    count={mediaItems.length}
                    busy={session.busy}
                    onSelect={(id) => void session.selectFolder(id)}
                    onAdd={session.openAddDialog}
                  />
                  <div className="mobile-toolbar-actions">
                    <Button
                      className="select-start"
                      variant="ghost"
                      aria-label="Select images"
                      disabled={!mediaItems.length || session.busy}
                      onClick={() => selection.begin()}
                    >
                      <span>Select</span>
                    </Button>
                    <PhotoModeToggle
                      photosOnly={photosOnly}
                      onToggle={() => setPhotosOnly((value) => !value)}
                    />
                  </div>
                </div>
                <div className="desktop-browser-toolbar">
                  <BrowserToolbar
                    leading={restoreFolders}
                    photosOnly={photosOnly}
                    onTogglePhotoMode={() => setPhotosOnly((value) => !value)}
                    name={title}
                    path={path}
                    count={mediaItems.length}
                    size={size}
                    onSize={setSize}
                    onSelect={() => selection.begin()}
                    disabled={!mediaItems.length || session.busy}
                  />
                </div>
              </>
            )}

            {session.banners.map((banner) => (
              <CatalogBannerRow
                key={banner.title}
                banner={banner}
                actionRef={
                  banner.action === "Retry import" ? bannerAction : undefined
                }
                actionLoading={session.retrying}
                onAction={handleBannerAction}
              />
            ))}

            {session.phase === "reopening" ? (
              <div className="state-panel" role="status" data-testid="catalog-state">
                <span className="spinner large" aria-hidden="true" />
                <h2>Reopening your libraries…</h2>
              </div>
            ) : session.phase === "recovery" ? (
              <div className="state-panel" role="alert" data-testid="catalog-state">
                <AlertCircle size={32} aria-hidden="true" />
                <h2>The library needs repair</h2>
                <p>
                  The catalog file is damaged. Keep a copy and start a new library.
                </p>
                <Button variant="primary" onClick={() => void session.rebuild()}>
                  Keep a copy and start a new library
                </Button>
              </div>
            ) : session.phase === "empty" ? (
              <div className="state-panel" data-testid="catalog-state">
                <span className="empty-icon">
                  <Images size={36} aria-hidden="true" />
                </span>
                <h2>A home for your images</h2>
                <p>
                  Add a folder to start exploring.
                  <br />
                  Nothing is uploaded, moved or copied.
                </p>
                <Button variant="primary" onClick={session.openAddDialog}>
                  <FolderPlus size={18} aria-hidden="true" />
                  Add your first folder
                </Button>
                <span className="supported-types">
                  JPEG · HEIC · PNG · TIFF · WebP · AVIF · GIF · BMP · RAW
                </span>
              </div>
            ) : mediaItems.length > 0 ? (
              <PrototypeGrid
                key={`${session.selectedFolderId}:${trimmedQuery}`}
                items={mediaItems}
                size={size}
                photosOnly={photosOnly}
                sourceAvailable={session.sourceAvailable}
                selecting={selection.mode}
                isSelected={selection.isSelected}
                onToggle={selection.toggle}
                onBegin={selection.begin}
                onOpen={() => undefined}
              />
            ) : (
              <div className="state-panel" data-testid="catalog-state">
                <Images size={32} aria-hidden="true" />
                {trimmedQuery ? (
                  <>
                    <h2>No matching images</h2>
                    <p>
                      Try a different filename in {session.folder?.name ?? "this folder"}.
                    </p>
                    <Button onClick={() => setQuery("")}>Clear search</Button>
                  </>
                ) : (
                  <>
                    <h2>No images in this folder</h2>
                    <p>Choose another folder.</p>
                  </>
                )}
              </div>
            )}

            {selection.mode && (
              <PersistentSelectionActions
                count={selection.count}
                busy={false}
                onInvert={selection.invert}
                onClear={selection.clear}
              />
            )}
          </main>
        </div>
      </div>

      <dialog
        className="folder-dialog"
        aria-labelledby={addTitleId}
        ref={dialog}
        onCancel={(event) => {
          event.preventDefault();
          if (!session.adding) session.closeAddDialog();
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget && !session.adding) {
            session.closeAddDialog();
          }
        }}
      >
        <div className="dialog-heading">
          <FolderOpen size={24} aria-hidden="true" />
          <Button
            size="icon"
            variant="ghost"
            aria-label="Close folder picker"
            disabled={session.adding}
            onClick={session.closeAddDialog}
          >
            <X size={18} />
          </Button>
        </div>
        <h2 id={addTitleId}>Add a folder</h2>
        <p>Your originals stay where they are.</p>
        {session.addError && (
          <div className="catalog-dialog-error" role="alert">
            <p>{session.addError.message}</p>
            {session.addError.conflict && (
              <Button
                size="small"
                onClick={() =>
                  session.openExisting(session.addError?.conflict?.sourceId ?? "")
                }
              >
                Open {session.addError.conflict.displayName}
              </Button>
            )}
          </div>
        )}
        <Button
          variant="primary"
          loading={session.adding}
          onClick={() =>
            void session.chooseFolder(session.addError ? NEXT_PATH : HOME_PATH)
          }
        >
          <FolderPlus size={18} aria-hidden="true" />
          {session.addError ? "Choose another folder" : "Choose folder…"}
        </Button>
      </dialog>

      <div className="notice" role="status" data-testid="catalog-notice">
        {session.notice}
      </div>
    </div>
  );
}
