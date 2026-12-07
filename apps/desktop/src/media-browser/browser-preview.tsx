import { useMemo } from "react";
import { createLibrary, demoAdapter } from "./fixtures";
import type { BrowserState, LibraryAdapter } from "./model";
import { MediaBrowserSession } from "./browser";
export type MediaBrowserProps = {
  initialState?: BrowserState;
  count?: number;
  adapter?: LibraryAdapter;
  brokenImage?: boolean;
  theme?: "dark" | "light";
  selectionPreview?: boolean;
  failFirstAction?: boolean;
  initialSidebarCollapsed?: boolean;
  initialPhotosOnly?: boolean;
  initialSearch?: string;
  folderDepth?: 5 | 8;
};
// Storybook fixture boundary. Changing fixture controls deliberately starts a fresh session.
export function MediaBrowser({
  initialState = "ready",
  count = 72,
  adapter = demoAdapter,
  brokenImage = false,
  theme = "dark",
  selectionPreview = false,
  failFirstAction = false,
  initialSidebarCollapsed = false,
  initialPhotosOnly = false,
  initialSearch = "",
  folderDepth = 5,
}: MediaBrowserProps) {
  const initialLibrary = useMemo(
    () =>
      initialState === "ready"
        ? createLibrary(count, folderDepth)
        : { folders: [], items: [] },
    [initialState, count, folderDepth],
  );
  const seed = JSON.stringify([
    initialState,
    count,
    folderDepth,
    selectionPreview,
    failFirstAction,
    initialSidebarCollapsed,
    initialPhotosOnly,
    initialSearch,
  ]);
  const query = initialSearch.trim().toLocaleLowerCase();
  const initialSelection =
    selectionPreview && initialState === "ready"
      ? [0, 1, 3, 4]
          .filter((i) => {
            const item = initialLibrary.items[i];
            return (
              item && (!query || item.name.toLocaleLowerCase().includes(query))
            );
          })
          .map((i) => initialLibrary.items[i].id)
      : [];
  return (
    <MediaBrowserSession
      initialExpandedFolders={initialLibrary.folders
        .map((f) => f.parentId)
        .filter((id): id is string => Boolean(id))}
      key={seed}
      {...{
        initialLibrary,
        adapter,
        initialState,
        initialSelection,
        brokenImage,
        theme,
        failFirstAction,
        initialSidebarCollapsed,
        initialPhotosOnly,
        initialSearch,
      }}
    />
  );
}
