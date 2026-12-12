import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { Check, ImageOff } from "lucide-react";
import { gridWindow } from "@baseline/model";
import type { CatalogItem } from "./mock-catalog";
import {
  previewLabel,
  previewStateFor,
  type TileState,
} from "./preview-state";

/**
 * Prototype grid for the PX-02-T04 preview states.
 *
 * It reuses the shipped layout algorithm (`gridWindow`), the shipped tile
 * classes and the shipped selection affordances, and adds the one thing the
 * shipped grid cannot express today: a per-tile preview state (rendered,
 * unsupported, too large, unavailable). Private prototype only.
 */
const CatalogTile = memo(function CatalogTile({
  item,
  index,
  photosOnly,
  sourceAvailable,
  selecting,
  checked,
  onToggle,
  onBegin,
  onOpen,
  register,
}: {
  item: CatalogItem;
  index: number;
  photosOnly: boolean;
  sourceAvailable: boolean;
  selecting: boolean;
  checked: boolean;
  onToggle: (id: string) => void;
  onBegin: (id: string) => void;
  onOpen: (index: number) => void;
  register: (id: string, node: HTMLButtonElement | null) => void;
}) {
  const [failed, setFailed] = useState(false);
  const declared = previewStateFor(item, sourceAvailable, index);
  const state: TileState =
    failed && declared.kind === "rendered" ? { kind: "failed" } : declared;
  const label = previewLabel(state);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const origin = useRef({ x: 0, y: 0 });
  const suppressClick = useRef(false);
  const stopPress = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  return (
    <button
      ref={(node) => register(item.id, node)}
      type="button"
      title={item.name}
      data-index={index}
      data-preview-state={state.kind}
      className={`image-tile${checked ? " is-selected" : ""}`}
      aria-pressed={selecting ? checked : undefined}
      aria-label={`${
        selecting ? (checked ? "Deselect" : "Select") : "Open"
      } ${item.name}${label ? `, ${label.toLocaleLowerCase()}` : ""}`}
      onClick={() => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (selecting) onToggle(item.id);
        else onOpen(index);
      }}
      onPointerDown={(event) => {
        suppressClick.current = false;
        if (selecting || event.pointerType === "mouse" || event.button !== 0) return;
        origin.current = { x: event.clientX, y: event.clientY };
        timer.current = setTimeout(() => {
          suppressClick.current = true;
          onBegin(item.id);
        }, 500);
      }}
      onPointerMove={(event) => {
        if (
          Math.abs(event.clientX - origin.current.x) > 8 ||
          Math.abs(event.clientY - origin.current.y) > 8
        ) {
          stopPress();
        }
      }}
      onPointerUp={stopPress}
      onPointerCancel={stopPress}
    >
      <span className="thumbnail">
        {state.kind === "rendered" ? (
          <img
            src={state.url}
            alt=""
            decoding="async"
            loading="lazy"
            onError={() => setFailed(true)}
          />
        ) : (
          <span className="thumbnail-error" data-preview-state={state.kind}>
            {state.kind === "unavailable" && (
              <ImageOff size={22} aria-hidden="true" />
            )}
            <span>{label}</span>
            <span className="preview-extension">
              {item.extension.toLocaleUpperCase()}
            </span>
          </span>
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

export function PrototypeGrid({
  items,
  size,
  photosOnly = false,
  sourceAvailable,
  selecting = false,
  isSelected = () => false,
  onToggle = () => {},
  onBegin = () => {},
  onOpen = () => {},
}: {
  items: CatalogItem[];
  size: number;
  photosOnly?: boolean;
  sourceAvailable: boolean;
  selecting?: boolean;
  isSelected?: (id: string) => boolean;
  onToggle?: (id: string) => void;
  onBegin?: (id: string) => void;
  onOpen?: (index: number) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const frame = useRef(0);
  const [viewport, setViewport] = useState({ width: 900, height: 600, top: 0 });

  const measure = useCallback(() => {
    const node = root.current;
    if (!node) return;
    setViewport({
      width: node.clientWidth,
      height: node.clientHeight,
      top: node.scrollTop,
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

  const register = useCallback(
    (id: string, node: HTMLButtonElement | null) => {
      if (node) buttons.current.set(id, node);
      else buttons.current.delete(id);
    },
    [],
  );

  function moveFocus(event: React.KeyboardEvent) {
    const target = event.target as HTMLElement;
    const current = target.closest<HTMLButtonElement>(".image-tile");
    if (!current) return;
    const index = Number(current.dataset.index);
    let next = index;
    if (event.key === "ArrowRight") next += 1;
    else if (event.key === "ArrowLeft") next -= 1;
    else if (event.key === "ArrowDown") next += layout.columns;
    else if (event.key === "ArrowUp") next -= layout.columns;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    else return;
    event.preventDefault();
    next = Math.max(0, Math.min(items.length - 1, next));
    const y = Math.floor(next / layout.columns) * layout.rowHeight;
    const node = root.current;
    if (
      node &&
      (y < node.scrollTop ||
        y + layout.rowHeight > node.scrollTop + node.clientHeight)
    ) {
      node.scrollTop = y;
      measure();
    }
    requestAnimationFrame(() =>
      buttons.current.get(items[next].id)?.focus({ preventScroll: true }),
    );
  }

  return (
    <div
      className={`grid-scroll${viewport.width < 600 ? " compact-grid" : ""}${
        photosOnly ? " photos-only-grid" : ""
      }`}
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
          {items.slice(layout.start, layout.end).map((item, offset) => {
            const index = layout.start + offset;
            return (
              <CatalogTile
                key={item.id}
                item={item}
                index={index}
                photosOnly={photosOnly}
                sourceAvailable={sourceAvailable}
                selecting={selecting}
                checked={selecting && isSelected(item.id)}
                onToggle={onToggle}
                onBegin={onBegin}
                onOpen={onOpen}
                register={register}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
}
