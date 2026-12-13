import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, ChevronDown, Folder, FolderOpen } from "lucide-react";
import { indexFolders, type MediaFolder } from "../model";
export function FolderTree({
  folders,
  selected,
  onSelect,
  onExpand,
  onLoadMore,
  moreFolders,
  busy = false,
  label = "Folders",
  initialExpandedIds = [],
  expanded: sharedExpanded,
  onExpandedChange,
}: {
  folders: MediaFolder[];
  selected: string;
  onSelect: (id: string) => void;
  onExpand?: (id: string) => void;
  onLoadMore?: (id: string) => void;
  moreFolders?: Record<string, string>;
  busy?: boolean;
  label?: string;
  initialExpandedIds?: string[];
  /**
   * Open branches. The desktop sidebar and the mobile switcher pass the same
   * in-memory set, so dismissing the popup or crossing the compact breakpoint
   * keeps the branches the user opened. Uncontrolled when omitted.
   */
  expanded?: Set<string>;
  onExpandedChange?: (next: Set<string>) => void;
}) {
  const index = useMemo(() => indexFolders(folders), [folders]);
  const [ownExpanded, setOwnExpanded] = useState(
    () =>
      new Set([
        ...index.roots.map((folder) => folder.id),
        ...initialExpandedIds,
      ]),
  );
  const expanded = sharedExpanded ?? ownExpanded;
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const nav = useRef<HTMLElement>(null);
  const commit = useCallback(
    (next: Set<string>) => {
      if (sharedExpanded === undefined) setOwnExpanded(next);
      onExpandedChange?.(next);
    },
    [onExpandedChange, sharedExpanded],
  );
  const commitRef = useRef(commit);
  commitRef.current = commit;
  const initialIds = useRef(initialExpandedIds);
  const seeded = useRef(false);
  // Roots are opened when the tree first has records, and the selected folder's
  // ancestors whenever the selection changes. A library added later arrives
  // collapsed, and a branch the user collapsed by hand stays collapsed. When
  // the session owner supplies the shared set it also owns the seeding, so a
  // remount (popup dismiss, breakpoint change) never re-opens a branch the
  // user closed and a page arrival never re-opens one either.
  useEffect(() => {
    if (sharedExpanded !== undefined) return;
    const next = new Set(expandedRef.current);
    let added = false;
    if (
      !seeded.current &&
      (index.roots.length > 0 || initialIds.current.length > 0)
    ) {
      seeded.current = true;
      // The caller's initial branches seed once, so a later collapse survives
      // the folder pages that keep arriving.
      for (const id of initialIds.current) {
        if (!next.has(id)) {
          next.add(id);
          added = true;
        }
      }
      for (const root of index.roots) {
        if (!next.has(root.id)) {
          next.add(root.id);
          added = true;
        }
      }
    }
    let folder = index.byId.get(selected);
    const visited = new Set<string>();
    while (folder?.parentId && !visited.has(folder.id)) {
      visited.add(folder.id);
      if (!next.has(folder.parentId)) {
        next.add(folder.parentId);
        added = true;
      }
      folder = index.byId.get(folder.parentId);
    }
    if (added) commitRef.current(next);
  }, [selected, index, sharedExpanded]);
  // A deep current folder must stay reachable without hunting through the
  // scroll position, in the sidebar and in the mobile popup alike. The scroll
  // is armed on mount and by a selection change only, so browsing elsewhere in
  // a large tree is never yanked back to the current row.
  const scrollPending = useRef(true);
  useEffect(() => {
    if (selected) scrollPending.current = true;
  }, [selected]);
  useEffect(() => {
    if (!scrollPending.current) return;
    const row = nav.current?.querySelector<HTMLElement>(
      ".folder-tree-row.is-current",
    );
    // The ancestors may only render on the next commit; stay armed until the
    // current row actually exists.
    if (!row) return;
    scrollPending.current = false;
    row.scrollIntoView?.({ block: "nearest" });
  }, [selected, index, expanded]);
  // Crossing the compact breakpoint replaces the visible surface without a new
  // selection; the row has to be placed in the sidebar's own scroll viewport
  // again because the tree was hidden when the choice was made.
  useEffect(() => {
    const nudge = () => {
      const tree = nav.current;
      if (!tree || tree.getBoundingClientRect().height === 0) return;
      tree
        .querySelector<HTMLElement>(".folder-tree-row.is-current")
        ?.scrollIntoView?.({ block: "nearest" });
    };
    window.addEventListener("resize", nudge);
    return () => window.removeEventListener("resize", nudge);
  }, []);
  function branch(id: string) {
    const open = expanded.has(id);
    const next = new Set(expanded);
    if (open) next.delete(id);
    else {
      next.add(id);
      // Children of a durable folder are read only when first expanded.
      onExpand?.(id);
    }
    commit(next);
  }
  function renderFolder(
    folder: MediaFolder,
    depth: number,
    ancestors: Set<string>,
  ): React.ReactNode {
    if (ancestors.has(folder.id)) return null;
    const children = index.children.get(folder.id) ?? [],
      open = expanded.has(folder.id),
      more = moreFolders?.[folder.id],
      canExpand =
        children.length > 0 || (folder.childCount ?? 0) > 0 || Boolean(more);
    const path = new Set(ancestors);
    path.add(folder.id);
    return (
      <li key={folder.id}>
        <div
          className={`folder-tree-row${selected === folder.id ? " is-current" : ""}`}
          style={{
            paddingLeft: depth * 12,
            minWidth: depth > 4 ? 208 + (depth - 4) * 12 : undefined,
          }}
        >
          {canExpand ? (
            <button
              className="folder-branch-toggle"
              disabled={busy}
              aria-label={`${open ? "Collapse" : "Expand"} ${folder.name}`}
              aria-expanded={open}
              onClick={() => branch(folder.id)}
            >
              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          ) : (
            <span className="tree-branch-spacer" />
          )}
          <button
            className="folder-tree-select"
            disabled={busy}
            aria-label={`${folder.name} ${folder.count.toLocaleString()}`}
            aria-current={selected === folder.id ? "page" : undefined}
            onClick={() => onSelect(folder.id)}
          >
            {selected === folder.id ? (
              <FolderOpen size={17} />
            ) : (
              <Folder size={17} />
            )}
            <span className="folder-tree-name" title={folder.path}>
              {folder.name}
            </span>
            <small className="folder-count">
              {folder.count.toLocaleString()}
            </small>
          </button>
        </div>
        {open && children.length > 0 && (
          <ul>
            {children.map((child) => renderFolder(child, depth + 1, path))}
          </ul>
        )}
        {open && more && (
          <button
            className="folder-more"
            disabled={busy}
            aria-label={`Load more folders in ${folder.name}`}
            onClick={() => onLoadMore?.(folder.id)}
          >
            Load more
          </button>
        )}
      </li>
    );
  }
  return (
    <nav className="folder-tree" aria-label={label} ref={nav}>
      <ul>{index.roots.map((folder) => renderFolder(folder, 0, new Set()))}</ul>
    </nav>
  );
}
