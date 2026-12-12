import { useId, useRef } from "react";
import { Copy, FolderInput, MoreHorizontal, Trash2 } from "lucide-react";
import { Button } from "@baseline-ui";

/**
 * Spike-only composition. PX-02 ships no file actions, so Move, Copy and
 * Delete stay visible but disabled with an explicit reason. The note is the
 * accessible description for each disabled control.
 */
export function PersistentSelectionActions({
  count,
  busy,
  onInvert,
  onClear,
}: {
  count: number;
  busy: boolean;
  onInvert: () => void;
  onClear: () => void;
}) {
  const reasonId = useId();
  const more = useRef<HTMLDetailsElement>(null);
  function closeMore() {
    if (!more.current) return;
    more.current.open = false;
    more.current.querySelector("summary")?.focus();
  }
  return (
    <>
      <p className="sr-only" id={reasonId}>
        Move, Copy and Delete aren&apos;t available yet. Originals stay untouched.
      </p>
      <footer className="selection-actions" aria-label="Selection actions">
        <Button variant="ghost" disabled aria-describedby={reasonId}>
          <FolderInput aria-hidden="true" />
          <span>Move</span>
        </Button>
        <Button variant="ghost" disabled aria-describedby={reasonId}>
          <Copy aria-hidden="true" />
          <span>Copy</span>
        </Button>
        <Button
          variant="ghost"
          className="danger-action"
          disabled
          aria-describedby={reasonId}
        >
          <Trash2 aria-hidden="true" />
          <span>Delete</span>
        </Button>
        <details
          className="more-actions"
          ref={more}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node)) {
              event.currentTarget.open = false;
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" && event.currentTarget.open) {
              event.preventDefault();
              event.stopPropagation();
              closeMore();
            }
          }}
        >
          <summary aria-label="More selection actions">
            <MoreHorizontal aria-hidden="true" />
            <span>More</span>
          </summary>
          <div className="more-menu">
            <button
              disabled={busy || count === 0}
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
      </footer>
    </>
  );
}
