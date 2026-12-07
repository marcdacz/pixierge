import { descendantFolderIds, type Library } from "./model";

export type SessionAction = "move" | "copy" | "delete";
export function applySessionAction(
  library: Library,
  ids: Set<string>,
  action: SessionAction,
  target: string,
  sequence: number,
): Library {
  if (action !== "delete" && !library.folders.some((f) => f.id === target))
    throw new Error("Choose an available destination folder.");
  if (!ids.size) throw new Error("Select at least one image.");
  let items = library.items;
  if (action === "delete") items = items.filter((i) => !ids.has(i.id));
  if (action === "move")
    items = items.map((i) => (ids.has(i.id) ? { ...i, folderId: target } : i));
  if (action === "copy")
    items = [
      ...items,
      ...items
        .filter((i) => ids.has(i.id))
        .map((i, n) => ({
          ...i,
          id: `copy-${sequence}-${n}`,
          folderId: target,
          name: i.name.replace(/(\.[^.]+)$/, " copy$1"),
        })),
    ];
  return {
    ...library,
    items,
    folders: library.folders.map((f) => {
      const ids = descendantFolderIds(library.folders, f.id);
      return {
        ...f,
        count:
          f.id === "field"
            ? items.length
            : items.filter((item) => ids.has(item.folderId)).length,
      };
    }),
  };
}
