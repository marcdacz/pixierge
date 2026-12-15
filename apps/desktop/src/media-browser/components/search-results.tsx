import { memo, useCallback, useEffect, useRef, useState } from "react";
import { ThumbnailCache } from "../thumbnail-cache";
import type { PreviewCache } from "../catalog-preview";
import { useThumbnail } from "../use-thumbnail";
import type { FolderTrailSegment } from "../catalog-bridge";
import type { MediaItem } from "../model";
import { ResultBreadcrumbs } from "./result-breadcrumbs";

const EMPTY_TRAIL: FolderTrailSegment[] = [];

function SearchResultThumbnail({
  item,
  cache,
  previewCache,
}: {
  item: MediaItem;
  cache: ThumbnailCache;
  previewCache?: PreviewCache;
}) {
  const thumbnail = useThumbnail(item, cache, previewCache);
  if (thumbnail.url) {
    return (
      <span className="thumbnail search-result-thumbnail">
        <img src={thumbnail.url} alt="" decoding="async" loading="lazy" />
      </span>
    );
  }
  return (
    <span className="thumbnail search-result-thumbnail">
      <span className="thumbnail-pending" aria-label="Preparing preview" />
    </span>
  );
}

const SearchResultCard = memo(function SearchResultCard({
  item,
  index,
  trail,
  cache,
  previewCache,
  photosOnly,
  onOpen,
  onOpenTrail,
}: {
  item: MediaItem;
  index: number;
  trail: FolderTrailSegment[];
  cache: ThumbnailCache;
  previewCache?: PreviewCache;
  photosOnly: boolean;
  onOpen: (index: number) => void;
  onOpenTrail: (
    item: MediaItem,
    folderId: string,
    destination: boolean,
  ) => void;
}) {
  const trailPath = trail
    .map((segment) => segment.name)
    .filter(Boolean)
    .join(" / ");
  const accessibleName = trailPath
    ? `Open ${item.name} in ${trailPath}`
    : `Open ${item.name}`;
  return (
    <li className="search-result-card" data-search-result-id={item.id}>
      <button
        type="button"
        className="search-result-open"
        aria-label={accessibleName}
        title={accessibleName}
        onClick={() => onOpen(index)}
      >
        <SearchResultThumbnail
          item={item}
          cache={cache}
          previewCache={previewCache}
        />
        {!photosOnly && (
          <strong className="search-result-name">{item.name}</strong>
        )}
      </button>
      {!photosOnly && (
        <ResultBreadcrumbs
          segments={trail}
          filename={item.name}
          onSelect={(folderId, destination) =>
            onOpenTrail(item, folderId, destination)
          }
        />
      )}
    </li>
  );
});

/**
 * Scoped search results: each card keeps the real item ID in its data
 * attribute, opens the viewer, and carries the engine's root-to-folder trail.
 * Memoized cards and stable handlers mean a new page only mounts new cards.
 */
export function SearchResults({
  items,
  trails,
  previewCache,
  photosOnly = false,
  onOpen,
  onOpenTrail,
  focusItemId,
  onFocusItem,
  onNearEnd,
  stalePaused = false,
}: {
  items: MediaItem[];
  trails: Record<string, FolderTrailSegment[]>;
  previewCache?: PreviewCache;
  photosOnly?: boolean;
  onOpen: (index: number) => void;
  onOpenTrail: (
    item: MediaItem,
    folderId: string,
    destination: boolean,
  ) => void;
  focusItemId: string | null;
  onFocusItem: (itemId: string) => void;
  onNearEnd?: () => void;
  stalePaused?: boolean;
}) {
  const [cache] = useState(() => new ThumbnailCache());
  useEffect(() => () => cache.dispose(), [cache]);
  const root = useRef<HTMLUListElement>(null);
  const openRef = useRef(onOpen);
  openRef.current = onOpen;
  const openTrailRef = useRef(onOpenTrail);
  openTrailRef.current = onOpenTrail;
  const handleOpen = useCallback((index: number) => openRef.current(index), []);
  const handleOpenTrail = useCallback(
    (item: MediaItem, folderId: string, destination: boolean) =>
      openTrailRef.current(item, folderId, destination),
    [],
  );
  const focusRef = useRef(onFocusItem);
  focusRef.current = onFocusItem;

  useEffect(() => {
    if (!focusItemId || !root.current) return;
    const cards = Array.from(
      root.current.querySelectorAll<HTMLElement>("[data-search-result-id]"),
    );
    const card = cards.find(
      (entry) => entry.getAttribute("data-search-result-id") === focusItemId,
    );
    const button = card?.querySelector<HTMLButtonElement>(
      ".search-result-open",
    );
    if (!button) return;
    button.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    button.focus({ preventScroll: true });
    focusRef.current(focusItemId);
  }, [focusItemId, items]);

  return (
    <ul
      ref={root}
      className={`search-results${photosOnly ? " photos-only" : ""}`}
      aria-label="Search results"
      onScroll={(event) => {
        if (stalePaused || !onNearEnd) return;
        const element = event.currentTarget;
        if (
          element.scrollHeight - element.scrollTop - element.clientHeight <=
          480
        ) {
          onNearEnd();
        }
      }}
    >
      {items.map((item, index) => (
        <SearchResultCard
          key={item.id}
          item={item}
          index={index}
          trail={trails[item.folderId] ?? EMPTY_TRAIL}
          cache={cache}
          previewCache={previewCache}
          photosOnly={photosOnly}
          onOpen={handleOpen}
          onOpenTrail={handleOpenTrail}
        />
      ))}
    </ul>
  );
}
