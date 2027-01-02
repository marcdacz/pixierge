import { describe, it, expect, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { useThumbnail } from "./use-thumbnail";
import type { MediaItem } from "./model";
import type { ThumbnailCache } from "./thumbnail-cache";
import type { PreviewCache } from "./catalog-preview";
import { CatalogError } from "./catalog-bridge";

const baseItem: MediaItem = {
  id: "test-1",
  name: "test.jpg",
  folderId: "folder-1",
  thumbnail: "data:thumb",
  full: "",
  width: 0,
  height: 0,
};

describe("useThumbnail", () => {
  it("useThumbnail_WithoutSourceFileOrPreviewId_ReturnsThumbnailUrl", () => {
    const cache = {} as ThumbnailCache;
    const { result } = renderHook(() => useThumbnail(baseItem, cache));

    expect(result.current.url).toBe("data:thumb");
    expect(result.current.error).toBe(false);
  });

  it("useThumbnail_SourceFileProvided_AcquiresThumbnail", async () => {
    const itemWithSourceFile = {
      ...baseItem,
      sourceFile: new File(["test"], "test.jpg", { type: "image/jpeg" }),
    };

    const mockLease = {
      promise: Promise.resolve("blob:file"),
      release: vi.fn(),
    };

    const cache = {
      acquire: vi.fn().mockReturnValue(mockLease),
    } as unknown as ThumbnailCache;

    const { result } = renderHook(() =>
      useThumbnail(itemWithSourceFile, cache),
    );

    await waitFor(() => {
      expect(result.current.url).toBe("blob:file");
      expect(result.current.error).toBeFalsy();
    });

    expect(cache.acquire).toHaveBeenCalledWith(itemWithSourceFile.sourceFile);
  });

  it("useThumbnail_PreviewIdProvided_AcquiresAndResolvesPreview", async () => {
    const itemWithPreview = {
      ...baseItem,
      previewId: "p1",
      extension: "jpg",
    };

    const mockLease = {
      promise: Promise.resolve("blob:resolved"),
      release: vi.fn(),
    };

    const previewCache = {
      acquire: vi.fn().mockReturnValue(mockLease),
    } as unknown as PreviewCache;

    const cache = {} as ThumbnailCache;

    const { result } = renderHook(() =>
      useThumbnail(itemWithPreview, cache, previewCache),
    );

    await waitFor(() => {
      expect(result.current.url).toBe("blob:resolved");
    });
  });

  it("useThumbnail_PreviewRejectedWithCatalogError_SetsErrorWithCatalogErrorCode", async () => {
    const itemWithPreview = {
      ...baseItem,
      previewId: "p1",
      extension: "jpg",
    };

    const catalogError = new CatalogError({
      code: "PREVIEW_UNSUPPORTED",
      message: "x",
      retryable: false,
    });

    const mockLease = {
      promise: Promise.reject(catalogError),
      release: vi.fn(),
    };

    const previewCache = {
      acquire: vi.fn().mockReturnValue(mockLease),
    } as unknown as PreviewCache;

    const cache = {} as ThumbnailCache;

    const { result } = renderHook(() =>
      useThumbnail(itemWithPreview, cache, previewCache),
    );

    await waitFor(() => {
      expect(result.current.error).toBe(true);
      expect(result.current.reason).toBe("PREVIEW_UNSUPPORTED");
    });
  });

  it("useThumbnail_NonCatalogErrorRejection_SetsPreviewFailedReason", async () => {
    const itemWithPreview = {
      ...baseItem,
      previewId: "p1",
      extension: "jpg",
    };

    const mockLease = {
      promise: Promise.reject(new Error("generic error")),
      release: vi.fn(),
    };

    const previewCache = {
      acquire: vi.fn().mockReturnValue(mockLease),
    } as unknown as PreviewCache;

    const cache = {} as ThumbnailCache;

    const { result } = renderHook(() =>
      useThumbnail(itemWithPreview, cache, previewCache),
    );

    await waitFor(() => {
      expect(result.current.error).toBe(true);
      expect(result.current.reason).toBe("PREVIEW_FAILED");
    });
  });

  it("useThumbnail_UnmountBeforePromiseRejection_ReleasesLeaseWithoutErrors", async () => {
    const itemWithPreview = {
      ...baseItem,
      previewId: "p1",
      extension: "jpg",
    };

    let resolveReject: (value?: unknown) => void;
    const mockLease = {
      promise: new Promise((_, reject) => {
        resolveReject = reject;
      }),
      release: vi.fn(),
    };

    const previewCache = {
      acquire: vi.fn().mockReturnValue(mockLease),
    } as unknown as PreviewCache;

    const cache = {} as ThumbnailCache;

    const consoleErrorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    const { unmount } = renderHook(() =>
      useThumbnail(itemWithPreview, cache, previewCache),
    );

    unmount();

    // Reject the promise after unmount
    resolveReject!(new Error("test error"));

    // Flush promises
    await Promise.resolve();
    await Promise.resolve();

    // Assert lease.release was called on unmount
    expect(mockLease.release).toHaveBeenCalledTimes(1);

    // Assert no console errors (act/state warnings)
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });
});
