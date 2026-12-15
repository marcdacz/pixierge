import { ChevronRight } from "lucide-react";
import { Button } from "@pixierge/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { FolderTrailSegment } from "../catalog-bridge";

export const ELLIPSIS_WIDTH = 26;

/**
 * Number of trailing trail segments that fit beside the overflow trigger.
 * Every segment fit keeps all of them; otherwise the destination (last
 * segment) always remains visible and ancestors are added from the right
 * until the available width is exhausted.
 */
export function fitTrailSegments(widths: number[], available: number): number {
  if (widths.length <= 1) return widths.length;
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= available) return widths.length;
  let remaining = available - ELLIPSIS_WIDTH - widths[widths.length - 1];
  let count = 1;
  for (let index = widths.length - 2; index >= 0; index -= 1) {
    if (widths[index] > remaining) break;
    remaining -= widths[index];
    count += 1;
  }
  return count;
}

const estimateWidth = (name: string, current: boolean) =>
  Math.ceil(name.length * 7) + 26 + (current ? 0 : 0);

// One shared measuring context and one shared ResizeObserver keep hundreds of
// result cards from each allocating their own canvas/observer.
let sharedContext: CanvasRenderingContext2D | null | undefined;
function measuringContext(): CanvasRenderingContext2D | null {
  if (sharedContext !== undefined) return sharedContext;
  const canMeasureCanvas =
    typeof navigator !== "undefined" &&
    !/jsdom/i.test(navigator.userAgent) &&
    typeof document !== "undefined";
  sharedContext = canMeasureCanvas
    ? (document.createElement("canvas").getContext?.("2d") ?? null)
    : null;
  return sharedContext;
}
const sharedCallbacks = new Map<Element, () => void>();
let sharedObserver: ResizeObserver | null = null;
function observeWidth(element: Element, callback: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  sharedObserver ??= new ResizeObserver((entries) => {
    for (const entry of entries) {
      const callback = sharedCallbacks.get(entry.target);
      if (callback) callback();
    }
  });
  sharedCallbacks.set(element, callback);
  sharedObserver.observe(element);
  return () => {
    sharedCallbacks.delete(element);
    sharedObserver?.unobserve(element);
  };
}
let fontsPromise: Promise<unknown> | null = null;
function documentFontsReady(): Promise<unknown> | null {
  if (typeof document === "undefined" || !document.fonts?.ready) return null;
  fontsPromise ??= document.fonts.ready;
  return fontsPromise;
}

/**
 * One result's root-to-folder trail. Collapses ancestors by measured width
 * into a keyboard-accessible overflow popover; the destination stays visible
 * and actionable.
 */
export function ResultBreadcrumbs({
  segments,
  filename,
  onSelect,
}: {
  segments: FolderTrailSegment[];
  filename?: string;
  onSelect: (folderId: string, destination: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const firstItem = useRef<HTMLButtonElement>(null);
  const popoverId = useId();
  const [visibleCount, setVisibleCount] = useState(segments.length);

  useEffect(() => {
    setOpen(false);
  }, [segments]);

  useEffect(() => {
    const element = root.current;
    if (!element || !segments.length) return;
    let cancelled = false;
    const measure = () => {
      if (cancelled || !root.current) return;
      const context = measuringContext();
      const style = getComputedStyle(root.current);
      const widths = segments.map((segment, index) => {
        if (context && style.fontSize) {
          context.font = `${index === segments.length - 1 ? 600 : 400} ${style.fontSize} ${style.fontFamily}`;
          return Math.ceil(context.measureText(segment.name).width) + 26;
        }
        return estimateWidth(segment.name, index === segments.length - 1);
      });
      const available = root.current.clientWidth || 320;
      const next = fitTrailSegments(widths, available);
      setVisibleCount((current) => (current === next ? current : next));
    };
    measure();
    const stopObserving = observeWidth(element, measure);
    const fonts = documentFontsReady();
    if (fonts) {
      void fonts.then(() => {
        if (!cancelled && element.isConnected) measure();
      });
    }
    return () => {
      cancelled = true;
      stopObserving();
    };
  }, [segments]);

  useEffect(() => {
    if (!open) return;
    firstItem.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  const chain = useMemo(() => segments, [segments]);
  if (!chain.length) return null;
  const compact = visibleCount < chain.length;
  const hidden = compact ? chain.slice(0, chain.length - visibleCount) : [];
  const visible: Array<FolderTrailSegment | null> = compact
    ? [null, ...chain.slice(chain.length - visibleCount)]
    : chain;
  const destination = chain[chain.length - 1];

  function closeAndFocus() {
    setOpen(false);
    trigger.current?.focus();
  }

  return (
    <nav
      ref={root}
      className="folder-breadcrumbs result-breadcrumbs"
      aria-label={filename ? `Folder path for ${filename}` : "Folder path"}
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
            className={`folder-breadcrumb-segment${item?.id === destination.id ? " is-current" : ""}`}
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
            ) : (
              <button
                type="button"
                className={
                  item.id === destination.id
                    ? "folder-breadcrumb-link folder-breadcrumb-current"
                    : "folder-breadcrumb-link"
                }
                title={item.name}
                onClick={() => onSelect(item.id, item.id === destination.id)}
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
                    onSelect(item.id, item.id === destination.id);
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
