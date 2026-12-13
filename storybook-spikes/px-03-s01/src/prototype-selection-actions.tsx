import { Copy, FolderInput, MoreHorizontal, Trash2 } from "lucide-react";
import { Button } from "@baseline-ui";

/**
 * Spike-only composition. File operations are deliberately unavailable:
 * PX-03-T04 requires a typed result descriptor and a future operation contract,
 * not session mutation from this prototype.
 */
export function PrototypeSelectionActions() {
  const reason =
    "Unavailable in this prototype: no filesystem or catalog changes are implemented.";
  return (
    <footer className="selection-actions" aria-label="Selection actions">
      <Button variant="ghost" disabled title={reason}>
        <FolderInput />
        <span>Move</span>
      </Button>
      <Button variant="ghost" disabled title={reason}>
        <Copy />
        <span>Copy</span>
      </Button>
      <Button
        variant="ghost"
        className="danger-action"
        disabled
        title={reason}
      >
        <Trash2 />
        <span>Delete</span>
      </Button>
      <Button variant="ghost" disabled title={reason}>
        <MoreHorizontal />
        <span>More</span>
      </Button>
    </footer>
  );
}
