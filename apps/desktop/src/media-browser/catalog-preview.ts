// Renderer-side preview cache for the durable library.
//
// Reads are keyed by item id only, coalesced per id, capped at two decodes and
// an LRU of 96 rendered URLs. Nothing is persisted and no path is involved:
// bytes come back from the host already resolved from the catalog.

import { CatalogError } from "./catalog-bridge";

/** The indexed formats the renderer can display from their own bytes. */
export const PREVIEW_EXTENSIONS = [
  "jpg",
  "jpeg",
  "png",
  "gif",
  "webp",
  "avif",
  "heic",
  "heif",
  "tif",
  "tiff",
  "bmp",
] as const;

export function isPreviewable(extension?: string): boolean {
  return Boolean(
    extension &&
    (PREVIEW_EXTENSIONS as readonly string[]).includes(
      extension.toLocaleLowerCase(),
    ),
  );
}

export function previewMimeType(extension?: string): string {
  switch (extension?.toLocaleLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "avif":
      return "image/avif";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "tif":
    case "tiff":
      return "image/tiff";
    case "bmp":
      return "image/bmp";
    default:
      return "application/octet-stream";
  }
}

export type PreviewInput = { id: string; extension?: string };
export type PreviewMode = "thumb" | "full";
export type PreviewLease = { promise: Promise<string>; release: () => void };
export type PreviewDecoded = { url: string; original: boolean };

export class PreviewCache {
  private entries = new Map<string, PreviewEntry>();
  private queue: PreviewEntry[] = [];
  private running = 0;
  constructor(
    private read: (itemId: string) => Promise<ArrayBuffer>,
    private decode: (
      blob: Blob,
      original?: boolean,
    ) => Promise<PreviewDecoded> = decodePreview,
    private revoke: (url: string) => void = URL.revokeObjectURL,
    private capacity = 96,
    private concurrency = 2,
  ) {}
  /** The bounded full-size read the viewer uses; no downscale, same limiter. */
  acquireFull(input: PreviewInput): PreviewLease {
    return this.acquire(input, "full");
  }
  acquire(input: PreviewInput, mode: PreviewMode = "thumb"): PreviewLease {
    const key = `${mode}:${input.id}`;
    let entry = this.entries.get(key);
    if (!entry) {
      let resolve!: (url: string) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<string>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      entry = {
        key,
        input,
        mode,
        users: 0,
        originalBacked: false,
        promise,
        resolve,
        reject,
        started: false,
      };
      this.entries.set(key, entry);
      this.queue.push(entry);
    }
    entry.users++;
    // Map insertion order is the recency order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.pump();
    let released = false;
    return {
      promise: entry.promise,
      release: () => {
        if (released) return;
        released = true;
        entry.users--;
        // Original-backed URLs (full-size reads and undecoded fallbacks) hold
        // source bytes, so they are revoked as soon as their last lease ends.
        if (!entry.users && entry.originalBacked) this.remove(entry);
        else if (!entry.url && !entry.users) this.remove(entry);
        this.trim();
      },
    };
  }
  dispose() {
    for (const entry of this.entries.values()) this.remove(entry);
    this.queue = [];
  }
  private remove(entry: PreviewEntry) {
    if (this.entries.get(entry.key) !== entry) return;
    this.entries.delete(entry.key);
    if (entry.url) this.revoke(entry.url);
    if (!entry.started) {
      this.queue = this.queue.filter((job) => job !== entry);
      entry.reject(
        new CatalogError({
          code: "PREVIEW_CANCELLED",
          message: "Preview cancelled.",
          retryable: true,
        }),
      );
    }
  }
  private trim() {
    for (const entry of this.entries.values()) {
      if (this.entries.size <= this.capacity) break;
      if (!entry.users && entry.url) this.remove(entry);
    }
  }
  private pump() {
    while (this.running < this.concurrency && this.queue.length) {
      const entry = this.queue.shift()!;
      entry.started = true;
      this.running++;
      void Promise.resolve()
        .then(() => this.render(entry.input, entry.mode))
        .then(
          (decoded) => {
            if (this.entries.get(entry.key) !== entry) {
              this.revoke(decoded.url);
              entry.reject(
                new CatalogError({
                  code: "PREVIEW_CANCELLED",
                  message: "Preview cancelled.",
                  retryable: true,
                }),
              );
            } else {
              entry.url = decoded.url;
              entry.originalBacked = decoded.original;
              entry.resolve(decoded.url);
              this.trim();
            }
          },
          (error) => {
            entry.reject(error);
            this.remove(entry);
          },
        )
        .finally(() => {
          this.running--;
          this.pump();
        });
    }
  }
  private async render(
    input: PreviewInput,
    mode: PreviewMode,
  ): Promise<PreviewDecoded> {
    // RAW is refused locally so the host never reads it; the label is the
    // contract's "No preview".
    if (!isPreviewable(input.extension)) {
      throw new CatalogError({
        code: "PREVIEW_UNSUPPORTED",
        message: "This format has no preview yet.",
        retryable: false,
      });
    }
    const bytes = await this.read(input.id);
    const blob = new Blob([bytes], {
      type: previewMimeType(input.extension),
    });
    // The viewer shows the original bytes; thumbnails are downscaled.
    return this.decode(blob, mode === "full");
  }
}

type PreviewEntry = {
  key: string;
  input: PreviewInput;
  mode: PreviewMode;
  users: number;
  started: boolean;
  url?: string;
  /** True when the URL wraps source bytes rather than a downscaled thumbnail. */
  originalBacked: boolean;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (error: unknown) => void;
};

/**
 * Downscale through `createImageBitmap` and return one WebP object URL. If the
 * decoder refuses the format, the original bytes become the URL instead: the
 * `<img>` fallback is the path the HEIC probe exercised.
 */
export async function decodePreview(
  blob: Blob,
  original = false,
): Promise<PreviewDecoded> {
  // The viewer takes the bytes unchanged; a thumbnail is downscaled.
  if (original) return { url: URL.createObjectURL(blob), original: true };
  try {
    const bitmap = await createImageBitmap(blob, {
      resizeWidth: 512,
      resizeQuality: "low",
    });
    try {
      const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Preview canvas is unavailable");
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const encoded = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob(
          (value) =>
            value
              ? resolve(value)
              : reject(new Error("Preview encoding failed")),
          "image/webp",
          0.8,
        ),
      );
      return { url: URL.createObjectURL(encoded), original: false };
    } finally {
      bitmap.close();
    }
  } catch {
    return { url: URL.createObjectURL(blob), original: true };
  }
}
