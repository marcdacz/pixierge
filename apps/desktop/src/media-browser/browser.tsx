import { useTheme } from "../use-theme";
import { lazy, Suspense, useId } from "react";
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
import { ImageGrid } from "./components/image-grid";
import { FolderSwitcher } from "./components/folder-switcher";
import {
  SelectionHeader,
  SelectionActions,
  SessionActionDialog,
} from "./components/selection-controls";
import {
  useBrowserSession,
  type BrowserSessionOptions,
} from "./use-browser-session";
const ImageViewer = lazy(() =>
  import("./components/image-viewer").then((module) => ({
    default: module.ImageViewer,
  })),
);
export function MediaBrowserSession({
  theme: initialTheme = "dark",
  persistTheme = false,
  ...options
}: BrowserSessionOptions & {
  theme?: "dark" | "light";
  persistTheme?: boolean;
}) {
  const { theme, toggleTheme } = useTheme(initialTheme, persistTheme);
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
  } = useBrowserSession(options);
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
              selectFolder("field");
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
            disabled={selection.mode || state === "loading"}
            busy={search !== deferredSearch}
          />
          <div className="header-actions">
            <ThemeToggle theme={theme} onToggle={toggleTheme} />
            <NotificationBell />
          </div>
        </header>
        <div className="app-body">
          <FolderSidebar
            id={sidebarId}
            initialExpandedIds={options.initialExpandedFolders}
            collapsed={sidebarCollapsed}
            onCollapse={toggleSidebar}
            folders={library.folders}
            selected={selected}
            onSelect={selectFolder}
            onAdd={() => picker.current?.showModal()}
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
                    selected={selected}
                    name={folder?.name || "Media"}
                    count={items.length}
                    busy={state === "loading"}
                    onSelect={selectFolder}
                    onAdd={() => picker.current?.showModal()}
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
                <div className="desktop-browser-toolbar">
                  <BrowserToolbar
                    leading={restoreFolders}
                    photosOnly={photosOnly}
                    onTogglePhotoMode={togglePhotoMode}
                    name={folder?.name || "Your images"}
                    path={folder?.path || "Media"}
                    count={items.length}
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
            {state === "ready" && items.length > 0 ? (
              <ImageGrid
                key={`${selected}:${deferredSearch.trim().toLocaleLowerCase()}`}
                items={items}
                size={size}
                photosOnly={photosOnly}
                onOpen={open}
                restoreId={restoreId}
                selecting={selection.mode}
                isSelected={selection.isSelected}
                onToggle={selection.toggle}
                onBegin={selection.begin}
              />
            ) : (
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
                      <Button
                        variant="primary"
                        onClick={() => picker.current?.showModal()}
                      >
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
                    <Button
                      variant="primary"
                      onClick={() => picker.current?.showModal()}
                    >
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
            {selection.mode && (
              <SelectionActions
                count={selection.count}
                busy={actionBusy}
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
