import { useEffect, useMemo, useState } from "react";
import { ChevronRight, ChevronDown, Folder, FolderOpen } from "lucide-react";
import { indexFolders, type MediaFolder } from "../model";
export function FolderTree({
  folders,
  selected,
  onSelect,
  busy = false,
  label = "Folders",
  initialExpandedIds = [],
}: {
  folders: MediaFolder[];
  selected: string;
  onSelect: (id: string) => void;
  busy?: boolean;
  label?: string;
  initialExpandedIds?: string[];
}) {
  const index = useMemo(() => indexFolders(folders), [folders]);
  const [expanded, setExpanded] = useState(
    () =>
      new Set([
        ...index.roots.map((folder) => folder.id),
        ...initialExpandedIds,
      ]),
  );
  useEffect(() => {
    setExpanded((old) => {
      const next = new Set(old);
      let folder = index.byId.get(selected);
      const visited = new Set<string>();
      while (folder?.parentId && !visited.has(folder.id)) {
        visited.add(folder.id);
        next.add(folder.parentId);
        folder = index.byId.get(folder.parentId);
      }
      return next;
    });
  }, [selected, index]);
  function branch(id: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }
  function renderFolder(
    folder: MediaFolder,
    depth: number,
    ancestors: Set<string>,
  ): React.ReactNode {
    if (ancestors.has(folder.id)) return null;
    const children = index.children.get(folder.id) ?? [],
      open = expanded.has(folder.id);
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
          {children.length ? (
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
        {children.length > 0 && open && (
          <ul>
            {children.map((child) => renderFolder(child, depth + 1, path))}
          </ul>
        )}
      </li>
    );
  }
  return (
    <nav className="folder-tree" aria-label={label}>
      <ul>{index.roots.map((folder) => renderFolder(folder, 0, new Set()))}</ul>
    </nav>
  );
}
