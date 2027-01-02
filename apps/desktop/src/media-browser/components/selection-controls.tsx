import { useEffect, useRef, useState, useId, type ReactNode } from "react";
import { X, FolderInput, Copy, Trash2, MoreHorizontal } from "lucide-react";
import { Button } from "@pixierge/ui";
import type { MediaFolder } from "../model";
import type { SessionAction } from "../session-actions";
export function SelectionHeader({
  count,
  name,
  total,
  busy,
  onCancel,
  onSelectAll,
  viewTools,
}: {
  viewTools?: ReactNode;
  count: number;
  name: string;
  total: number;
  busy: boolean;
  onCancel: () => void;
  onSelectAll: () => void;
}) {
  return (
    <>
      <header className="selection-header">
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          <X size={20} />
          Cancel
        </Button>
        <h1 aria-live="polite">{count.toLocaleString()} selected</h1>
        <Button
          className="select-all"
          variant="ghost"
          disabled={busy || count === total}
          onClick={onSelectAll}
        >
          Select all
        </Button>
      </header>
      <div className="selection-context-row">
        <p className="selection-context">
          {name} · {total.toLocaleString()} items
        </p>
        <div className="selection-view-tools">{viewTools}</div>
      </div>
    </>
  );
}
export function SelectionActions({
  count,
  busy,
  onAction,
  onInvert,
  onClear,
  disabled = false,
  note,
}: {
  count: number;
  busy: boolean;
  onAction: (action: SessionAction) => void;
  onInvert: () => void;
  onClear: () => void;
  /** Durable mode disables file actions until file operations are available. */
  disabled?: boolean;
  note?: string;
}) {
  const more = useRef<HTMLDetailsElement>(null);
  function closeMore() {
    if (!more.current) return;
    more.current.open = false;
    more.current.querySelector("summary")?.focus();
  }
  return (
    <footer className="selection-actions" aria-label="Selection actions">
      <Button
        variant="ghost"
        disabled={disabled || !count || busy}
        title={disabled ? note : undefined}
        onClick={() => onAction("move")}
      >
        <FolderInput />
        <span>Move</span>
      </Button>
      <Button
        variant="ghost"
        disabled={disabled || !count || busy}
        title={disabled ? note : undefined}
        onClick={() => onAction("copy")}
      >
        <Copy />
        <span>Copy</span>
      </Button>
      <Button
        variant="ghost"
        className="danger-action"
        disabled={disabled || !count || busy}
        title={disabled ? note : undefined}
        onClick={() => onAction("delete")}
      >
        <Trash2 />
        <span>Delete</span>
      </Button>
      <details
        className="more-actions"
        ref={more}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node))
            e.currentTarget.open = false;
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape" && e.currentTarget.open) {
            e.preventDefault();
            e.stopPropagation();
            closeMore();
          }
        }}
      >
        <summary aria-label="More selection actions">
          <MoreHorizontal />
          <span>More</span>
        </summary>
        <div className="more-menu">
          <button
            disabled={busy}
            onClick={() => {
              onInvert();
              closeMore();
            }}
          >
            Invert selection
          </button>
          <button
            disabled={busy}
            onClick={() => {
              onClear();
              closeMore();
            }}
          >
            Clear selection
          </button>
        </div>
      </details>
      {note && (
        <p className="selection-note" role="status">
          {note}
        </p>
      )}
    </footer>
  );
}
export function SessionActionDialog({
  action,
  count,
  folders,
  busy,
  error,
  onClose,
  onConfirm,
}: {
  action: SessionAction;
  count: number;
  folders: MediaFolder[];
  busy: boolean;
  error: string;
  onClose: () => void;
  onConfirm: (target: string) => void;
}) {
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [target, setTarget] = useState(
    folders.find((f) => f.id !== "field")?.id || "field",
  );
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  useEffect(() => {
    if (error && !busy)
      ref.current?.querySelector<HTMLButtonElement>("[data-confirm]")?.focus();
  }, [error, busy]);
  const label =
    action === "move" ? "Move" : action === "copy" ? "Copy" : "Delete";
  return (
    <dialog
      className="folder-dialog action-dialog"
      ref={ref}
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const controls = Array.from(
          event.currentTarget.querySelectorAll<HTMLElement>(
            "button:not(:disabled), select:not(:disabled)",
          ),
        );
        const first = controls[0],
          last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onCancel={(e) => {
        if (busy) e.preventDefault();
        else onClose();
      }}
    >
      <div className="dialog-heading">
        <h2 id={titleId}>
          {label} {count.toLocaleString()} {count === 1 ? "image" : "images"}
        </h2>
        <Button
          size="icon"
          variant="ghost"
          aria-label="Close action dialog"
          disabled={busy}
          onClick={onClose}
        >
          <X size={18} />
        </Button>
      </div>
      <p>
        {action === "delete"
          ? "Remove the selected images from this session? Your original files stay untouched."
          : "Choose a destination in this library. Original files stay untouched."}
      </p>
      {action !== "delete" && (
        <label className="destination-label">
          Destination folder
          <select
            disabled={busy}
            autoFocus
            aria-label="Destination folder"
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          >
            {folders.map((f) => (
              <option key={f.id} value={f.id}>
                {f.path}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && (
        <p className="action-error" role="alert">
          {error}
        </p>
      )}
      <div className="dialog-actions">
        <Button disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="primary"
          className={action === "delete" ? "delete-confirm" : ""}
          data-confirm
          loading={busy}
          onClick={() => onConfirm(target)}
        >
          {error
            ? "Try again"
            : action === "delete"
              ? "Delete from session"
              : `${label} here`}
        </Button>
      </div>
    </dialog>
  );
}
