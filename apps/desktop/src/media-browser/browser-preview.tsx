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
  longFolderName?: boolean;
  manyChildFolders?: boolean;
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
  longFolderName = false,
  manyChildFolders = false,
}: MediaBrowserProps) {
  const initialLibrary = useMemo(() => {
    const library =
      initialState === "ready"
        ? createLibrary(count, folderDepth)
        : { folders: [], items: [] };
    const extraFolders = manyChildFolders
      ? Array.from({ length: 14 }, (_, index) => ({
          id: `field-collection-${index}`,
          parentId: "field",
          name: `Collection ${String(index + 1).padStart(2, "0")}`,
          path: `Field notes / Collection ${String(index + 1).padStart(2, "0")}`,
          count: 12 + index,
        }))
      : [];
    if (!longFolderName && !extraFolders.length) return library;
    return {
      ...library,
      folders: [...library.folders, ...extraFolders].map((entry) => {
        if (longFolderName && entry.id === "field") {
          const name =
            "Field notes from the northern ridge at golden hour and after dark with a hand-written index of every campsite and trail";
          return { ...entry, name, path: name };
        }
        if (longFolderName && entry.id === "alpine") {
          return {
            ...entry,
            name: "Alpine ridge expedition originals from the long way home",
          };
        }
        return entry;
      }),
    };
  }, [initialState, count, folderDepth, longFolderName, manyChildFolders]);
  const seed = JSON.stringify([
    initialState,
    count,
    folderDepth,
    selectionPreview,
    failFirstAction,
    initialSidebarCollapsed,
    initialPhotosOnly,
    initialSearch,
    longFolderName,
    manyChildFolders,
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
