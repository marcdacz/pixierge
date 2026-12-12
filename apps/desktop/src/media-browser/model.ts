export type MediaItem = {
  id: string;
  name: string;
  folderId: string;
  thumbnail: string;
  /** Browser-local source only; decoded thumbnails are generated on demand. */
  sourceFile?: File;
  /** Catalog item id for the durable library; previews are read by this id. */
  previewId?: string;
  /** Lowercased indexed extension, used to type preview bytes. */
  extension?: string;
  full: string;
  width: number;
  height: number;
};
export type MediaFolder = {
  parentId?: string;
  id: string;
  name: string;
  path: string;
  count: number;
  /** Direct child folders reported by the catalog (children load lazily). */
  childCount?: number;
};
export type Library = { folders: MediaFolder[]; items: MediaItem[] };
export type LibraryAdapter = {
  chooseFolder: (signal: AbortSignal) => Promise<Library | null>;
};
export type BrowserState = "ready" | "empty" | "loading" | "error";
export function gridWindow(
  count: number,
  width: number,
  height: number,
  top: number,
  size: number,
  compact = false,
  photosOnly = false,
) {
  const gap = photosOnly ? 4 : 8,
    caption = photosOnly ? 0 : compact ? 24 : 32,
    overscan = 2;
  const columns = Math.max(1, Math.floor((width + gap) / (size + gap)));
  const tileWidth = Math.max(1, (width - gap * (columns - 1)) / columns);
  const rowHeight =
    Math.round(tileWidth * (photosOnly ? 1 : compact ? 0.65 : 0.72)) +
    caption +
    gap;
  const rows = Math.ceil(count / columns);
  const startRow = Math.max(0, Math.floor(top / rowHeight) - overscan);
  const endRow = Math.min(
    rows,
    Math.ceil((top + height) / rowHeight) + overscan,
  );
  return {
    columns,
    tileWidth,
    rowHeight,
    start: startRow * columns,
    end: Math.min(count, endRow * columns),
    offset: startRow * rowHeight,
    totalHeight: rows * rowHeight,
  };
}

/** Build once per folder collection, then traverse only the relevant subtree. */
export function indexFolders(folders: MediaFolder[]) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const children = new Map<string, MediaFolder[]>();
  const roots: MediaFolder[] = [];
  for (const folder of folders) {
    if (!folder.parentId || !byId.has(folder.parentId)) roots.push(folder);
    else {
      const siblings = children.get(folder.parentId) ?? [];
      siblings.push(folder);
      children.set(folder.parentId, siblings);
    }
  }
  return { byId, children, roots };
}
export function descendantFolderIds(
  folders: MediaFolder[],
  root: string,
): Set<string> {
  const { children } = indexFolders(folders);
  const ids = new Set<string>();
  const pending = [root];
  while (pending.length) {
    const id = pending.pop()!;
    if (ids.has(id)) continue;
    ids.add(id);
    for (const child of children.get(id) ?? []) pending.push(child.id);
  }
  return ids;
}
