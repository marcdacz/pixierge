import { describe, expect, it } from "vitest";
import type { CatalogItem } from "./mock-catalog";
import {
  PREVIEW_MAX_BYTES,
  previewLabel,
  previewStateFor,
} from "./preview-state";

function item(partial: Partial<CatalogItem> = {}): CatalogItem {
  return {
    id: "itm-0001",
    folderId: "fld-root",
    name: "one.jpg",
    extension: "jpg",
    byteSize: 20480,
    modifiedAt: "2026-12-10T22:41:07Z",
    ...partial,
  };
}

describe("preview states", () => {
  it("renders a normal JPEG and the synthetic HEIC/TIFF fixtures", () => {
    expect(previewStateFor(item(), true)).toEqual({
      kind: "rendered",
      url: "/spike-previews/one.jpg",
    });
    expect(
      previewStateFor(item({ name: "photo.heic", extension: "heic" }), true),
    ).toEqual({ kind: "rendered", url: "/spike-previews/photo.heic" });
    expect(
      previewStateFor(item({ name: "scan.tiff", extension: "tiff" }), true),
    ).toEqual({ kind: "rendered", url: "/spike-previews/scan.tiff" });
  });

  it("refuses every RAW extension before any read", () => {
    for (const extension of ["dng", "cr2", "cr3", "nef", "arw", "orf", "raf", "rw2", "rwl", "srw", "pef"]) {
      const state = previewStateFor(
        item({ name: `capture.${extension}`, extension, byteSize: 1024 }),
        true,
      );
      expect(state).toEqual({ kind: "unsupported" });
      expect("url" in state).toBe(false);
    }
  });

  it("refuses a file above the 32 MiB cap without a read", () => {
    const state = previewStateFor(
      item({ name: "huge.png", extension: "png", byteSize: 41_943_040 }),
      true,
    );
    expect(state).toEqual({ kind: "too-large" });
    expect("url" in state).toBe(false);
  });

  it("keeps the cap boundary exact and byte based", () => {
    expect(
      previewStateFor(item({ byteSize: PREVIEW_MAX_BYTES }), true).kind,
    ).toBe("rendered");
    expect(
      previewStateFor(item({ byteSize: PREVIEW_MAX_BYTES + 1 }), true).kind,
    ).toBe("too-large");
  });

  it("reports unavailable for every item when the source is unavailable", () => {
    expect(previewStateFor(item(), false).kind).toBe("unavailable");
    expect(
      previewStateFor(item({ name: "photo.heic", extension: "heic" }), false),
    ).toEqual({ kind: "unavailable" });
  });

  it("uses the short approved copy per state and no label for a rendered tile", () => {
    expect(previewLabel({ kind: "rendered", url: "/x.jpg" })).toBeNull();
    expect(previewLabel({ kind: "unsupported" })).toBe("No preview");
    expect(previewLabel({ kind: "failed" })).toBe("No preview");
    expect(previewLabel({ kind: "too-large" })).toBe("Preview too large");
    expect(previewLabel({ kind: "unavailable" })).toBe("Preview unavailable");
  });

  it("falls back to the shipped photo fixtures for unnamed items", () => {
    expect(previewStateFor(item({ name: "cover.jpg" }), true, 3)).toEqual({
      kind: "rendered",
      url: "/photos/3-thumb.jpg",
    });
  });
});
