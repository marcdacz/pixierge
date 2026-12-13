import { FolderTree } from "./folder-tree";
import { useEffect, useRef, useState, useId } from "react";
import {
  Folder,
  FolderPlus,
  ChevronDown,
  Check,
  ArrowLeft,
} from "lucide-react";
import type { MediaFolder } from "../model";
import { Button } from "@pixierge/ui";
export function FolderSwitcher({
  folders,
  initialExpandedIds,
  homeId,
  expandedFolders,
  onExpandedChange,
  selected,
  name,
  count,
  busy,
  onSelect,
  onExpand,
  onLoadMore,
  moreFolders,
  onAdd,
}: {
  folders: MediaFolder[];
  initialExpandedIds?: string[];
  /** The catalog root this surface returns to; empty until it is resolved. */
  homeId?: string;
  expandedFolders?: Set<string>;
  onExpandedChange?: (next: Set<string>) => void;
  selected: string;
  name: string;
  count: number;
  busy: boolean;
  onSelect: (id: string) => void;
  onExpand?: (id: string) => void;
  onLoadMore?: (id: string) => void;
  moreFolders?: Record<string, string>;
  onAdd: () => void;
}) {
  const optionsId = useId();
  const [open, setOpen] = useState(false),
    root = useRef<HTMLDivElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  return (
    <div
      className="folder-switcher"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        className="folder-switch-trigger"
        ref={trigger}
        disabled={busy}
        aria-label={`Switch folder: ${name}`}
        title={name}
        aria-expanded={open}
        aria-controls={open ? optionsId : undefined}
        onClick={() => setOpen(!open)}
      >
        <Folder size={22} />
        <span>
          <strong>
            <span className="folder-switch-name">{name}</span>
            <ChevronDown size={18} />
          </strong>
          <small>
            {count.toLocaleString()} {count === 1 ? "item" : "items"}
          </small>
        </span>
      </button>
      {open && (
        <div className="folder-switch-options" id={optionsId}>
          <div className="folder-switch-heading">
            <Button
              variant="ghost"
              disabled={!homeId}
              onClick={() => {
                // The switcher's home action names the same resolved catalog
                // root the brand link uses; the retired fixture id is gone.
                if (!homeId) return;
                onSelect(homeId);
                setOpen(false);
                trigger.current?.focus();
              }}
            >
              <ArrowLeft size={18} />
              Media
            </Button>
            <Button
              size="icon"
              variant="ghost"
              aria-label="Add folder"
              onClick={() => {
                setOpen(false);
                onAdd();
              }}
            >
              <FolderPlus size={20} />
            </Button>
          </div>
          <FolderTree
            initialExpandedIds={initialExpandedIds}
            expanded={expandedFolders}
            onExpandedChange={onExpandedChange}
            folders={folders}
            selected={selected}
            label="Choose folder"
            onExpand={onExpand}
            onLoadMore={onLoadMore}
            moreFolders={moreFolders}
            onSelect={(id) => {
              onSelect(id);
              setOpen(false);
              trigger.current?.focus();
            }}
          />
        </div>
      )}
    </div>
  );
}
