/**
 * Private PX-02-T04 preview-state rules.
 *
 * Mirrors the approved `read_preview` policy: one item id per request, no
 * path, a 32 MiB cap, RAW refused before any read, and a metadata tile with a
 * short label for every refusal. This is fixture logic for the prototype, not
 * the production adapter.
 */

import type { CatalogItem } from "./mock-catalog";

/** Approved preview cap: files above it are refused, never truncated. */
export const PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

/** The 11 RAW extensions the approved contract refuses without a read. */
export const RAW_EXTENSIONS = new Set([
  "dng",
  "cr2",
  "cr3",
  "nef",
  "arw",
  "orf",
  "raf",
  "rw2",
  "rwl",
  "srw",
  "pef",
]);

export type PreviewState =
  | { kind: "rendered"; url: string }
  | { kind: "unsupported" }
  | { kind: "too-large" }
  | { kind: "unavailable" };

/** Momentary tile state while the fixture image loads or a decode fails. */
export type TileState = PreviewState | { kind: "failed" };

const NAMED_FIXTURES: Record<string, string> = {
  "one.jpg": "/spike-previews/one.jpg",
  "photo.heic": "/spike-previews/photo.heic",
  "scan.tiff": "/spike-previews/scan.tiff",
  // Deliberately not an image: exercises the decode-failure fallback.
  "broken.jpg": "/spike-previews/broken.jpg",
};

const FALLBACK_PREVIEWS = Array.from(
  { length: 12 },
  (_, index) => `/photos/${index}-thumb.jpg`,
);

export function previewUrl(item: CatalogItem, index: number): string {
  return (
    NAMED_FIXTURES[item.name.toLocaleLowerCase()] ??
    FALLBACK_PREVIEWS[index % FALLBACK_PREVIEWS.length]
  );
}

/**
 * No path, no read: an unavailable source, a RAW item and a file over the cap
 * are decided from catalog metadata alone, exactly as `read_preview` refuses
 * them before touching a file.
 */
export function previewStateFor(
  item: CatalogItem,
  sourceAvailable: boolean,
  index = 0,
): PreviewState {
  if (!sourceAvailable) return { kind: "unavailable" };
  if (RAW_EXTENSIONS.has(item.extension.toLocaleLowerCase())) {
    return { kind: "unsupported" };
  }
  if (item.byteSize > PREVIEW_MAX_BYTES) return { kind: "too-large" };
  return { kind: "rendered", url: previewUrl(item, index) };
}

export function previewLabel(state: TileState): string | null {
  switch (state.kind) {
    case "rendered":
      return null;
    case "unsupported":
    case "failed":
      return "No preview";
    case "too-large":
      return "Preview too large";
    case "unavailable":
      return "Preview unavailable";
  }
}
