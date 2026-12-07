import { FolderPlus, PanelLeftClose } from "lucide-react";
import { Button } from "@pixierge/ui";
import { FolderTree } from "./folder-tree";
import type { MediaFolder } from "../model";
export function FolderSidebar({
  id,
  folders,
  initialExpandedIds,
  selected,
  onSelect,
  onAdd,
  busy,
  collapsed = false,
  onCollapse,
}: {
  id: string;
  folders: MediaFolder[];
  initialExpandedIds?: string[];
  selected: string;
  onSelect: (id: string) => void;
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
          folders={folders}
          selected={selected}
          onSelect={onSelect}
          busy={busy}
        />
      ) : (
        <p className="sidebar-empty">Your folders will appear here.</p>
      )}
    </aside>
  );
}
