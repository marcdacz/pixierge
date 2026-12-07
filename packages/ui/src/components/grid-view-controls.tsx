import { RectangleHorizontal, Triangle, SlidersHorizontal } from "lucide-react";
import { Button } from "./button";
export function PhotoModeToggle({
  photosOnly,
  onToggle,
}: {
  photosOnly: boolean;
  onToggle: () => void;
}) {
  return (
    <Button
      className="photo-mode-toggle"
      size="icon"
      variant="ghost"
      aria-label={photosOnly ? "Show filenames" : "Hide filenames"}
      title={photosOnly ? "Show filenames" : "Photos only"}
      aria-pressed={photosOnly}
      onClick={onToggle}
    >
      <span className="photo-view-icon" aria-hidden="true">
        <Triangle size={8} />
        <RectangleHorizontal size={20} />
        <Triangle size={8} />
      </span>
    </Button>
  );
}
export function GridViewControls({
  photosOnly,
  onToggle,
  size,
  onSize,
}: {
  photosOnly: boolean;
  onToggle: () => void;
  size: number;
  onSize: (size: number) => void;
}) {
  return (
    <div className="grid-view-controls">
      <PhotoModeToggle photosOnly={photosOnly} onToggle={onToggle} />
      <label className="size-control">
        <SlidersHorizontal size={16} />
        <span className="sr-only">Thumbnail size</span>
        <input
          aria-label="Thumbnail size"
          type="range"
          min="96"
          max="288"
          step="24"
          value={size}
          onChange={(e) => onSize(Number(e.target.value))}
        />
      </label>
    </div>
  );
}
