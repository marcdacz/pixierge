import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  Maximize,
  Minus,
  Plus,
  RotateCcw,
  ImageOff,
} from "lucide-react";
import type { MediaItem } from "../model";
import { Button } from "@pixierge/ui";
export function ImageViewer({
  items,
  index,
  onNavigate,
  onClose,
  notice,
}: {
  items: MediaItem[];
  index: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
  notice?: ReactNode;
}) {
  const item = items[index];
  if (!item) return null;
  return (
    <div
      className="viewer"
      role="dialog"
      aria-modal="true"
      aria-label={`Image viewer: ${item.name}`}
    >
      <ViewerSurface
        key={item.id}
        item={item}
        index={index}
        count={items.length}
        onNavigate={onNavigate}
        onClose={onClose}
        notice={notice}
      />
    </div>
  );
}
function ViewerSurface({
  item,
  index,
  count,
  onNavigate,
  onClose,
  notice,
}: {
  item: MediaItem;
  index: number;
  count: number;
  onNavigate: (index: number) => void;
  onClose: () => void;
  notice?: ReactNode;
}) {
  const [zoom, setZoom] = useState(1),
    [pan, setPan] = useState({ x: 0, y: 0 }),
    [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const stage = useRef<HTMLDivElement>(null),
    dialog = useRef<HTMLDivElement>(null),
    close = useRef<HTMLButtonElement>(null),
    drag = useRef<{ x: number; y: number; px: number; py: number } | null>(
      null,
    );
  const zoomTo = (next: number) => {
    setZoom(Math.min(4, Math.max(1, next)));
    if (next <= 1) setPan({ x: 0, y: 0 });
  };
  useEffect(() => {
    close.current?.focus();
  }, []);
  useEffect(() => {
    const node = stage.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const next = Math.min(
        4,
        Math.max(1, zoom + (event.deltaY < 0 ? 0.25 : -0.25)),
      );
      setZoom(next);
      if (next === 1) setPan({ x: 0, y: 0 });
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [zoom]);
  function keyDown(e: React.KeyboardEvent) {
    const tag = (e.target as HTMLElement).tagName;
    if (tag === "INPUT") return;
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      if (index < count - 1) onNavigate(index + 1);
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      if (index > 0) onNavigate(index - 1);
    } else if (e.key === "+" || e.key === "=") {
      e.preventDefault();
      zoomTo(zoom + 0.25);
    } else if (e.key === "-") {
      e.preventDefault();
      zoomTo(zoom - 0.25);
    } else if (e.key === "0") {
      e.preventDefault();
      zoomTo(1);
    } else if (e.key === "Tab") {
      const buttons = Array.from(
        dialog.current!.querySelectorAll<HTMLButtonElement>(
          "button:not(:disabled)",
        ),
      );
      const first = buttons[0],
        last = buttons.at(-1);
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first?.focus();
      }
    }
  }
  return (
    <div className="viewer-inner" ref={dialog} onKeyDown={keyDown}>
      <header className="viewer-header">
        <Button ref={close} variant="ghost" onClick={onClose}>
          <ArrowLeft size={18} />
          Back to folder
        </Button>
        <div className="viewer-title">
          <strong>{item.name}</strong>
          <span>
            {index + 1} of {count.toLocaleString()}
          </span>
        </div>
        <span className="key-hint">Esc to close</span>
      </header>
      <div
        className="viewer-stage"
        ref={stage}
        onDoubleClick={() => zoomTo(zoom === 1 ? 2 : 1)}
        onPointerDown={(e) => {
          if (zoom <= 1 || e.button !== 0) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          drag.current = { x: e.clientX, y: e.clientY, px: pan.x, py: pan.y };
        }}
        onPointerMove={(e) => {
          if (drag.current)
            setPan({
              x: drag.current.px + e.clientX - drag.current.x,
              y: drag.current.py + e.clientY - drag.current.y,
            });
        }}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        style={{ cursor: zoom > 1 ? "grab" : "zoom-in" }}
      >
        {status === "loading" && (
          <span className="viewer-loading" role="status">
            <span className="spinner" />
            Loading image
          </span>
        )}
        {status === "error" ? (
          <div className="state-panel">
            <ImageOff />
            <h2>Image unavailable</h2>
            <p>The file may have moved or cannot be decoded.</p>
            <Button
              onClick={() => {
                setStatus("loading");
              }}
            >
              Try again
            </Button>
          </div>
        ) : (
          <img
            className="full-image"
            src={item.full}
            alt={item.name}
            decoding="async"
            draggable={false}
            onLoad={() => setStatus("ready")}
            onError={() => setStatus("error")}
            style={{
              transform: `translate3d(${pan.x}px,${pan.y}px,0) scale(${zoom})`,
              opacity: status === "ready" ? 1 : 0,
            }}
          />
        )}
      </div>
      <Button
        className="viewer-prev"
        size="icon"
        aria-label="Previous image"
        disabled={index === 0}
        onClick={() => onNavigate(index - 1)}
      >
        <ChevronLeft />
      </Button>
      <Button
        className="viewer-next"
        size="icon"
        aria-label="Next image"
        disabled={index === count - 1}
        onClick={() => onNavigate(index + 1)}
      >
        <ChevronRight />
      </Button>
      <footer className="viewer-footer">
        <span className="key-hint">← → Browse images</span>
        <div className="zoom-controls">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Zoom out"
            disabled={zoom <= 1}
            onClick={() => zoomTo(zoom - 0.25)}
          >
            <Minus size={18} />
          </Button>
          <output aria-live="polite">{Math.round(zoom * 100)}%</output>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Zoom in"
            disabled={zoom >= 4}
            onClick={() => zoomTo(zoom + 0.25)}
          >
            <Plus size={18} />
          </Button>
          <span className="divider" />
          <Button variant="ghost" onClick={() => zoomTo(1)}>
            <Maximize size={16} />
            Fit
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label="Reset zoom and pan"
            onClick={() => {
              zoomTo(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            <RotateCcw size={16} />
          </Button>
        </div>
        <span className="key-hint">Double-click to zoom</span>
      </footer>
      {notice}
    </div>
  );
}
