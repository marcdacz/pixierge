import { ChevronRight } from "lucide-react";
import { Button } from "@pixierge/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { MediaFolder } from "../model";

const MAX_BREADCRUMB_DEPTH = 64;

/** The loaded root-to-current path, never synthesised beyond available records. */
function resolveTrail(
  folders: MediaFolder[],
  folder: MediaFolder | undefined,
): { trail: MediaFolder[]; complete: boolean } {
  if (!folder) return { trail: [], complete: false };
  const byId = new Map(folders.map((entry) => [entry.id, entry]));
  const trail: MediaFolder[] = [];
  const seen = new Set<string>();
  let current: MediaFolder | undefined = folder;
  for (let depth = 0; depth < MAX_BREADCRUMB_DEPTH; depth += 1) {
    if (!current || seen.has(current.id)) break;
    seen.add(current.id);
    trail.unshift(current);
    if (!current.parentId) return { trail, complete: true };
    current = byId.get(current.parentId);
  }
  return { trail, complete: false };
}

export function folderTrail(
  folders: MediaFolder[],
  folder: MediaFolder | undefined,
): MediaFolder[] {
  return resolveTrail(folders, folder).trail;
}

export function FolderBreadcrumbs({
  folder,
  folders,
  onSelect,
}: {
  folder: MediaFolder | undefined;
  folders: MediaFolder[];
  onSelect: (folderId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const firstItem = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const { trail: chain, complete } = useMemo(
    () => resolveTrail(folders, folder),
    [folder, folders],
  );

  useEffect(() => {
    setOpen(false);
  }, [folder?.id]);

  useEffect(() => {
    if (!open) return;
    firstItem.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  if (!folder || !chain.length) return null;

  const compact = chain.length > 4;
  const hidden = compact ? chain.slice(1, -2) : [];
  const visible: Array<MediaFolder | null> = compact
    ? [chain[0], null, chain[chain.length - 2], chain[chain.length - 1]]
    : chain;

  function closeAndFocus() {
    setOpen(false);
    trigger.current?.focus();
  }

  function selectAncestor(folderId: string) {
    onSelect(folderId);
    requestAnimationFrame(() => root.current?.focus());
  }

  return (
    <nav
      ref={root}
      className="folder-breadcrumbs"
      aria-label="Folder path"
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          closeAndFocus();
        }
      }}
    >
      <div className="folder-breadcrumb-track">
        {visible.map((item, index) => (
          <span
            className={`folder-breadcrumb-segment${item?.id === folder.id ? " is-current" : ""}`}
            key={item?.id ?? "hidden"}
          >
            {index > 0 && <ChevronRight size={14} aria-hidden="true" />}
            {item === null ? (
              <span className="folder-breadcrumb-more">
                <Button
                  ref={trigger}
                  className="folder-breadcrumb-ellipsis"
                  size="icon"
                  variant="ghost"
                  aria-label={`Show ${hidden.length} hidden folders`}
                  aria-haspopup="dialog"
                  aria-expanded={open}
                  aria-controls={open ? popoverId : undefined}
                  title={`Show ${hidden.length} hidden folders`}
                  onClick={() => setOpen((value) => !value)}
                >
                  <span aria-hidden="true">…</span>
                </Button>
              </span>
            ) : item.id === folder.id ? (
              <span
                className="folder-breadcrumb-current"
                aria-current="page"
                title={complete ? item.name : folder.path}
              >
                {complete ? item.name : folder.path}
              </span>
            ) : (
              <button
                type="button"
                className="folder-breadcrumb-link"
                title={item.name}
                onClick={() => selectAncestor(item.id)}
              >
                {item.name}
              </button>
            )}
          </span>
        ))}
      </div>
      {open && (
        <div
          className="folder-breadcrumb-popover"
          id={popoverId}
          role="dialog"
          aria-label="Hidden folders"
        >
          <ul className="folder-breadcrumb-menu">
            {hidden.map((item, index) => (
              <li key={item.id}>
                <button
                  ref={index === 0 ? firstItem : undefined}
                  type="button"
                  title={item.name}
                  onClick={() => {
                    setOpen(false);
                    selectAncestor(item.id);
                  }}
                >
                  {item.name}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </nav>
  );
}
