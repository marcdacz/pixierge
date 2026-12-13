import { FolderPlus, PanelLeftClose } from "lucide-react";
import { Button } from "@pixierge/ui";
import { FolderTree } from "./folder-tree";
import type { MediaFolder } from "../model";
export function FolderSidebar({
  id,
  folders,
  initialExpandedIds,
  expandedFolders,
  onExpandedChange,
  selected,
  onSelect,
  onExpand,
  onLoadMore,
  moreFolders,
  onAdd,
  busy,
  collapsed = false,
  onCollapse,
}: {
  id: string;
  folders: MediaFolder[];
  initialExpandedIds?: string[];
  expandedFolders?: Set<string>;
  onExpandedChange?: (next: Set<string>) => void;
  selected: string;
  onSelect: (id: string) => void;
  onExpand?: (id: string) => void;
  onLoadMore?: (id: string) => void;
  moreFolders?: Record<string, string>;
  onAdd: () => void;
  busy: boolean;
  collapsed?: boolean;
  onCollapse?: () => void;
}) {
  return (
    <aside className="sidebar" id={id} hidden={collapsed}>
      <div className="sidebar-heading">
        <span>FOLDERS</span>
        <div className="folder-heading-actions">
          <Button
            size="icon"
            variant="ghost"
            aria-label="Add folder"
            title="Add folder"
            onClick={onAdd}
            disabled={busy}
          >
            <FolderPlus size={18} />
          </Button>
          {onCollapse && (
            <Button
              size="icon"
              variant="ghost"
              aria-label="Collapse folders"
              title="Collapse folders"
              aria-expanded={!collapsed}
              aria-controls={id}
              onClick={onCollapse}
            >
              <PanelLeftClose size={18} />
            </Button>
          )}
        </div>
      </div>
      {folders.length ? (
        <FolderTree
          initialExpandedIds={initialExpandedIds}
          expanded={expandedFolders}
          onExpandedChange={onExpandedChange}
          folders={folders}
          selected={selected}
          onSelect={onSelect}
          onExpand={onExpand}
          onLoadMore={onLoadMore}
          moreFolders={moreFolders}
          busy={busy}
        />
      ) : (
        <p className="sidebar-empty">Your folders will appear here.</p>
      )}
    </aside>
  );
}
