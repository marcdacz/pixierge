import {
  memo,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  useEffect,
} from "react";
import { ThumbnailCache } from "../thumbnail-cache";
import type { PreviewCache } from "../catalog-preview";
import { useThumbnail } from "../use-thumbnail";
import { ImageOff, Check } from "lucide-react";
import { gridWindow, type MediaItem } from "../model";
const ImageTile = memo(function ImageTile({
  item,
  cache,
  previewCache,
  index,
  onOpen,
  register,
  selecting,
  checked,
  onToggle,
  onBegin,
  photosOnly,
}: {
  photosOnly: boolean;
  selecting: boolean;
  checked: boolean;
  onToggle: (id: string) => void;
  onBegin: (id: string) => void;
  item: MediaItem;
  cache: ThumbnailCache;
  previewCache?: PreviewCache;
  index: number;
  onOpen: (index: number) => void;
  register: (id: string, node: HTMLButtonElement | null) => void;
}) {
  const [failedSource, setFailedSource] = useState<string | null>(null);
  const thumbnail = useThumbnail(item, cache, previewCache);
  const failed =
    thumbnail.error ||
    (thumbnail.url !== undefined && failedSource === thumbnail.url);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null),
    origin = useRef({ x: 0, y: 0 }),
    suppressClick = useRef(false);
  const stopPress = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => stopPress, []);
  return (
    <button
      ref={(node) => register(item.id, node)}
      type="button"
      title={item.name}
      data-index={index}
      data-item-id={item.id}
      className={`image-tile${checked ? " is-selected" : ""}`}
      aria-pressed={selecting ? checked : undefined}
      onClick={() => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (selecting) onToggle(item.id);
        else onOpen(index);
      }}
      onPointerDown={(e) => {
        suppressClick.current = false;
        if (selecting || e.pointerType === "mouse" || e.button !== 0) return;
        origin.current = { x: e.clientX, y: e.clientY };
        suppressClick.current = false;
        timer.current = setTimeout(() => {
          suppressClick.current = true;
          onBegin(item.id);
        }, 500);
      }}
      onPointerMove={(e) => {
        if (
          Math.abs(e.clientX - origin.current.x) > 8 ||
          Math.abs(e.clientY - origin.current.y) > 8
        )
          stopPress();
      }}
      onPointerUp={stopPress}
      onPointerCancel={stopPress}
      onContextMenu={(e) => {
        if (suppressClick.current) e.preventDefault();
      }}
      aria-label={`${selecting ? (checked ? "Deselect" : "Select") : "Open"} ${item.name}`}
    >
      <span className="thumbnail">
        {failed ? (
          thumbnail.reason === "PREVIEW_UNSUPPORTED" ||
          thumbnail.reason === "PREVIEW_TOO_LARGE" ? (
            <span className="thumbnail-error">
              {thumbnail.reason === "PREVIEW_UNSUPPORTED"
                ? "No preview"
                : "Preview too large"}
            </span>
          ) : (
            <span className="thumbnail-error">
              <ImageOff size={24} />
              Preview unavailable
            </span>
          )
        ) : thumbnail.url ? (
          <img
            src={thumbnail.url}
            alt=""
            decoding="async"
            loading="lazy"
            onError={() => setFailedSource(thumbnail.url!)}
          />
        ) : (
          <span className="thumbnail-pending" aria-label="Preparing preview" />
        )}
        {selecting && (
          <span
            className={`selection-check${checked ? " checked" : ""}`}
            aria-hidden="true"
          >
            {checked && <Check size={16} />}
          </span>
        )}
      </span>
      {!photosOnly && <span className="image-name">{item.name}</span>}
    </button>
  );
});
export function ImageGrid({
  items,
  size,
  onOpen,
  restoreId,
  photosOnly = false,
  selecting = false,
  isSelected = () => false,
  onToggle = () => {},
  onBegin = () => {},
  previewCache,
  onRestoreFocus,
}: {
  photosOnly?: boolean;
  selecting?: boolean;
  isSelected?: (id: string) => boolean;
  onToggle?: (id: string) => void;
  onBegin?: (id: string) => void;
  items: MediaItem[];
  size: number;
  onOpen: (index: number) => void;
  restoreId: string | null;
  previewCache?: PreviewCache;
  onRestoreFocus?: (id: string) => void;
}) {
  const [cache] = useState(() => new ThumbnailCache());
  useEffect(() => () => cache.dispose(), [cache]);
  const root = useRef<HTMLDivElement>(null),
    buttons = useRef(new Map<string, HTMLButtonElement>()),
    frame = useRef(0),
    pendingFocus = useRef<string | null>(null);
  const restoreFocusCallback = useRef(onRestoreFocus);
  restoreFocusCallback.current = onRestoreFocus;
  const [viewport, setViewport] = useState({ width: 900, height: 600, top: 0 });
  const measure = useCallback(() => {
    const n = root.current;
    if (n)
      setViewport({
        width: n.clientWidth,
        height: n.clientHeight,
        top: n.scrollTop,
      });
  }, []);
  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    if (root.current) observer.observe(root.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame.current);
    };
  }, [measure]);
  const layout = gridWindow(
    items.length,
    viewport.width,
    viewport.height,
    viewport.top,
    viewport.width < 600
      ? Math.min(size, Math.floor((viewport.width - 8) / 2))
      : size,
    viewport.width < 600,
    photosOnly,
  );
  const previousLayout = useRef(layout);
  useLayoutEffect(() => {
    const previous = previousLayout.current;
    previousLayout.current = layout;
    const node = root.current;
    if (
      !node ||
      !items.length ||
      (previous.columns === layout.columns &&
        previous.rowHeight === layout.rowHeight)
    )
      return;
    const anchor =
      Math.floor(node.scrollTop / previous.rowHeight) * previous.columns;
    node.scrollTop = Math.floor(anchor / layout.columns) * layout.rowHeight;
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- existing layout capture; review effect scheduling when changing grid layout.
  }, [layout.columns, layout.rowHeight, items.length, measure]);
  /** Focus a virtualized tile only once its node is actually mounted. */
  const register = useCallback((id: string, node: HTMLButtonElement | null) => {
    if (node) buttons.current.set(id, node);
    else buttons.current.delete(id);
    if (node && pendingFocus.current === id) {
      pendingFocus.current = null;
      node.focus({ preventScroll: true });
      restoreFocusCallback.current?.(id);
    }
  }, []);
  useLayoutEffect(() => {
    if (!restoreId) {
      pendingFocus.current = null;
      return;
    }
    const index = items.findIndex((i) => i.id === restoreId);
    if (index < 0) return;
    pendingFocus.current = restoreId;
    const n = root.current;
    if (!n) return;
    const y = Math.floor(index / layout.columns) * layout.rowHeight;
    if (
      y < n.scrollTop ||
      y + layout.rowHeight > n.scrollTop + n.clientHeight
    ) {
      n.scrollTop = y;
      measure();
    }
    const mounted = buttons.current.get(restoreId);
    if (mounted) {
      pendingFocus.current = null;
      mounted.focus({ preventScroll: true });
      restoreFocusCallback.current?.(restoreId);
    }
  }, [
    restoreId,
    items,
    layout.columns,
    layout.rowHeight,
    layout.start,
    layout.end,
    measure,
  ]);
  function moveFocus(event: React.KeyboardEvent) {
    const target = event.target as HTMLElement;
    const current = target.closest<HTMLButtonElement>(".image-tile");
    if (!current) return;
    const index = Number(current.dataset.index);
    let next = index;
    if (event.key === "ArrowRight") next++;
    else if (event.key === "ArrowLeft") next--;
    else if (event.key === "ArrowDown") next += layout.columns;
    else if (event.key === "ArrowUp") next -= layout.columns;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    next = Math.max(0, Math.min(items.length - 1, next));
    const y = Math.floor(next / layout.columns) * layout.rowHeight;
    const n = root.current!;
    if (
      y < n.scrollTop ||
      y + layout.rowHeight > n.scrollTop + n.clientHeight
    ) {
      n.scrollTop = y;
      measure();
    }
    requestAnimationFrame(() =>
      buttons.current.get(items[next].id)?.focus({ preventScroll: true }),
    );
  }
  return (
    <div
      className={`grid-scroll${viewport.width < 600 ? " compact-grid" : ""}${photosOnly ? " photos-only-grid" : ""}`}
      ref={root}
      role="region"
      aria-label="Images"
      tabIndex={-1}
      onKeyDown={moveFocus}
      onScroll={() => {
        cancelAnimationFrame(frame.current);
        frame.current = requestAnimationFrame(measure);
      }}
      data-mounted={Math.max(0, layout.end - layout.start)}
    >
      <div className="grid-spacer" style={{ height: layout.totalHeight }}>
        <div
          className="image-grid"
          style={{
            gap: photosOnly ? 4 : 8,
            gridTemplateColumns: `repeat(${layout.columns},minmax(0,1fr))`,
            transform: `translateY(${layout.offset}px)`,
          }}
        >
          {items.slice(layout.start, layout.end).map((item, i) => (
            <ImageTile
              key={item.id}
              item={item}
              cache={cache}
              previewCache={previewCache}
              photosOnly={photosOnly}
              index={layout.start + i}
              onOpen={onOpen}
              register={register}
              selecting={selecting}
              checked={selecting && isSelected(item.id)}
              onToggle={onToggle}
              onBegin={onBegin}
            />
          ))}
        </div>
      </div>
    </div>
  );
}
