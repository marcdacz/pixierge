import { CheckSquare } from "lucide-react";
import type { ReactNode } from "react";
import { GridViewControls } from "@pixierge/ui";
export function BrowserToolbar({
  name,
  path,
  count,
  size,
  onSize,
  onSelect,
  disabled = false,
  leading,
  photosOnly = false,
  onTogglePhotoMode = () => {},
}: {
  leading?: ReactNode;
  photosOnly?: boolean;
  onTogglePhotoMode?: () => void;
  onSelect?: () => void;
  disabled?: boolean;
  name: string;
  path: string;
  count: number;
  size: number;
  onSize: (size: number) => void;
}) {
  return (
    <header className="browser-toolbar">
      <div className="browser-heading">
        {leading}
        <div>
          <p className="breadcrumb">{path}</p>
          <div className="title-row">
            <h1>{name}</h1>
            <span>
              {count.toLocaleString()} {count === 1 ? "image" : "images"}
            </span>
          </div>
        </div>
      </div>
      <div className="toolbar-tools">
        {onSelect && (
          <button
            className="button button-ghost select-start"
            disabled={disabled}
            onClick={onSelect}
          >
            <CheckSquare size={18} />
            Select
          </button>
        )}
        <GridViewControls
          photosOnly={photosOnly}
          onToggle={onTogglePhotoMode}
          size={size}
          onSize={onSize}
        />
      </div>
    </header>
  );
}
