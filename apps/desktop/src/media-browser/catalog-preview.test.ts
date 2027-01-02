import { describe, expect, it, vi } from "vitest";
import {
  decodePreview,
  PreviewCache,
  isPreviewable,
  previewMimeType,
} from "./catalog-preview";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

const bytes = () => new ArrayBuffer(8);

describe("preview policy", () => {
  it("isPreviewable_MixedDisplayAndRawExtensions_ClassifiesAndMapsMimeTypes", () => {
    for (const extension of [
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
    ])
      expect(isPreviewable(extension)).toBe(true);
    for (const extension of [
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
    ])
      expect(isPreviewable(extension)).toBe(false);
    expect(previewMimeType("HEIC")).toBe("image/heic");
    expect(previewMimeType("tiff")).toBe("image/tiff");
    expect(previewMimeType("unknown")).toBe("application/octet-stream");
    // Additional MIME type coverage
    expect(previewMimeType("gif")).toBe("image/gif");
    expect(previewMimeType("webp")).toBe("image/webp");
    expect(previewMimeType("avif")).toBe("image/avif");
    expect(previewMimeType("heif")).toBe("image/heif");
    expect(previewMimeType("tif")).toBe("image/tiff");
    expect(previewMimeType("bmp")).toBe("image/bmp");
    expect(previewMimeType("png")).toBe("image/png");
    expect(previewMimeType("jpg")).toBe("image/jpeg");
  });
});

describe("preview cache", () => {
  it("PreviewCache_ConcurrentAcquiresForSameItem_ReadsItemOnce", async () => {
    const read = vi.fn(async () => bytes());
    const cache = new PreviewCache(read, async () => ({
      url: "blob:one",
      original: false,
    }));
    const first = cache.acquire({ id: "item-1", extension: "heic" });
    const second = cache.acquire({ id: "item-1", extension: "heic" });
    await expect(first.promise).resolves.toBe("blob:one");
    await expect(second.promise).resolves.toBe("blob:one");
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("item-1");
    first.release();
    second.release();
  });

  it("PreviewCache_AcquiringRawItem_RejectsWithoutReading", async () => {
    const read = vi.fn(async () => bytes());
    const cache = new PreviewCache(read, async () => ({
      url: "blob:raw",
      original: false,
    }));
    const lease = cache.acquire({ id: "raw-1", extension: "dng" });
    await expect(lease.promise).rejects.toMatchObject({
      code: "PREVIEW_UNSUPPORTED",
    });
    expect(read).not.toHaveBeenCalled();
    lease.release();
  });

  it("PreviewCache_ThreeAcquiresWithConcurrencyTwo_KeepsTwoReadsInFlight", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<ArrayBuffer>>>();
    const read = vi.fn((id: string) => {
      const entry = deferred<ArrayBuffer>();
      pending.set(id, entry);
      return entry.promise;
    });
    const cache = new PreviewCache(read, async () => ({
      url: "blob:x",
      original: false,
    }));
    const leases = ["a", "b", "c"].map((id) =>
      cache.acquire({ id, extension: "jpg" }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    pending.get("a")!.resolve(bytes());
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    pending.get("b")!.resolve(bytes());
    pending.get("c")!.resolve(bytes());
    await Promise.all(leases.map((lease) => lease.promise));
    leases.forEach((lease) => lease.release());
  });

  it("PreviewCache_ExceedingRenderCapacity_RevokesLeastRecentlyUsedUrl", async () => {
    const revoke = vi.fn();
    let call = 0;
    const cache = new PreviewCache(
      async () => bytes(),
      async () => ({ url: `blob:${++call}`, original: false }),
      revoke,
      1,
      2,
    );
    const first = cache.acquire({ id: "one", extension: "jpg" });
    await first.promise;
    first.release();
    const second = cache.acquire({ id: "two", extension: "jpg" });
    await second.promise;
    second.release();
    expect(revoke).toHaveBeenCalledWith("blob:1");
    expect(revoke).not.toHaveBeenCalledWith("blob:2");
  });

  it("PreviewCache_AcquiringFullAndThumb_ServesOriginalBytesSeparately", async () => {
    const read = vi.fn(async () => bytes());
    const decode = vi.fn(async (_blob: Blob, original?: boolean) => ({
      url: original ? "blob:original" : "blob:thumb",
      original: Boolean(original),
    }));
    const cache = new PreviewCache(read, decode);
    const full = cache.acquireFull({ id: "item-1", extension: "jpg" });
    const thumb = cache.acquire({ id: "item-1", extension: "jpg" });
    await expect(full.promise).resolves.toBe("blob:original");
    await expect(thumb.promise).resolves.toBe("blob:thumb");
    expect(decode.mock.calls.some((call) => call[1] === true)).toBe(true);
    expect(decode.mock.calls.some((call) => call[1] === false)).toBe(true);
    full.release();
    thumb.release();
  });

  it("PreviewCache_ReleasingLastLease_RevokesOriginalBackedUrl", async () => {
    const revoke = vi.fn();
    const cache = new PreviewCache(
      async () => bytes(),
      async (_blob, original) => ({
        url: original ? "blob:full" : "blob:fallback",
        original: true,
      }),
      revoke,
    );
    const full = cache.acquireFull({ id: "item-1", extension: "jpg" });
    await expect(full.promise).resolves.toBe("blob:full");
    full.release();
    expect(revoke).toHaveBeenCalledWith("blob:full");

    // An undecoded fallback also wraps source bytes and is revoked.
    const fallback = cache.acquire({ id: "item-2", extension: "heic" });
    await expect(fallback.promise).resolves.toBe("blob:fallback");
    fallback.release();
    expect(revoke).toHaveBeenCalledWith("blob:fallback");
  });

  it("PreviewCache_RemovingQueuedEntryBeforeStart_RejectsWithCancelled", async () => {
    const pending = new Map<string, ReturnType<typeof deferred<ArrayBuffer>>>();
    const read = vi.fn((id: string) => {
      const entry = deferred<ArrayBuffer>();
      pending.set(id, entry);
      return entry.promise;
    });
    const cache = new PreviewCache(read, async () => ({
      url: "blob:cancelled",
      original: false,
    }));
    const first = cache.acquire({ id: "a", extension: "jpg" });
    const second = cache.acquire({ id: "b", extension: "jpg" });
    const third = cache.acquire({ id: "c", extension: "jpg" });

    // Only first and second should be running
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    // Cancel the third while it's queued
    third.release();
    await expect(third.promise).rejects.toMatchObject({
      code: "PREVIEW_CANCELLED",
      retryable: true,
    });

    // Complete first to let second start
    pending.get("a")!.resolve(bytes());
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));

    // Clean up
    pending.get("b")!.resolve(bytes());
    await Promise.all([first.promise, second.promise]);
    first.release();
    second.release();
  });

  it("PreviewCache_RemovingEntryDuringDecode_RevokesUrlAndRejects", async () => {
    const revoke = vi.fn();
    let decodeCall = 0;
    const decodeStarted = deferred<void>();
    const decode = vi.fn(async () => {
      decodeCall++;
      if (decodeCall === 1) {
        decodeStarted.resolve();
      }
      return { url: `blob:${decodeCall}`, original: false };
    });
    const cache = new PreviewCache(async () => bytes(), decode, revoke, 2, 2);

    const first = cache.acquire({ id: "a", extension: "jpg" });
    const second = cache.acquire({ id: "b", extension: "jpg" });

    await decodeStarted.promise;

    // Remove first entry while decode is in flight
    first.release();

    await expect(first.promise).rejects.toMatchObject({
      code: "PREVIEW_CANCELLED",
    });

    // URL should be revoked when decode completes for removed entry
    await vi.waitFor(() =>
      expect(revoke).toHaveBeenCalledWith(expect.stringMatching(/blob:/)),
    );

    second.release();
  });

  it("PreviewCache_Dispose_CancelsPendingEntriesAndClearsQueue", async () => {
    const cache = new PreviewCache(
      () => new Promise<never>(() => {}),
      async () => ({ url: "blob:disposed", original: false }),
      () => {},
      2,
      1,
    );

    const a = cache.acquire({ id: "a", extension: "jpg" });
    const b = cache.acquire({ id: "b", extension: "jpg" });

    cache.dispose();

    await expect(b.promise).rejects.toMatchObject({
      code: "PREVIEW_CANCELLED",
    });

    const stale = cache.acquire({ id: "stale", extension: "jpg" });
    expect(stale.promise).not.toBe(b.promise);
  });

  it("PreviewCache_AddingThirdRenderAtCapacity_TrimsOldestRenderedUrl", async () => {
    const revoke = vi.fn();
    let counter = 0;
    const cache = new PreviewCache(
      async () => bytes(),
      async () => ({ url: `blob:${++counter}`, original: false }),
      revoke,
      2, // capacity of 2
      1, // concurrency of 1
    );

    const a = cache.acquire({ id: "a", extension: "jpg" });
    await a.promise;
    a.release();

    const b = cache.acquire({ id: "b", extension: "jpg" });
    await b.promise;
    b.release();

    // Now add c, should trim a (oldest with no users)
    const c = cache.acquire({ id: "c", extension: "jpg" });
    await c.promise;

    expect(revoke).toHaveBeenCalledWith("blob:1");
    c.release();
  });
});

describe("decodePreview", () => {
  it("decodePreview_WithOriginalTrue_ReturnsOriginalBlobUrl", async () => {
    const blob = new Blob(["x"], { type: "image/jpeg" });
    const createURL = vi.fn((b: Blob) => `blob:${Math.random()}`);
    vi.stubGlobal("URL", { ...URL, createObjectURL: createURL });
    try {
      const result = await decodePreview(blob, true);
      expect(result.original).toBe(true);
      expect(createURL).toHaveBeenCalledWith(blob);
      expect(result.url).toMatch(/^blob:/);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decodePreview_CreateImageBitmapRejects_FallsBackToOriginalUrl", async () => {
    const blob = new Blob(["x"], { type: "image/heic" });
    const createURL = vi.fn((b: Blob) => `blob:fallback`);
    vi.stubGlobal("URL", { ...URL, createObjectURL: createURL });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.reject(new Error())),
    );
    try {
      const result = await decodePreview(blob, false);
      expect(result.original).toBe(true);
      expect(result.url).toBe("blob:fallback");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("decodePreview_NullCanvasContext_ReturnsOriginalAndClosesBitmap", async () => {
    const blob = new Blob(["x"], { type: "image/jpeg" });
    const createURL = vi.fn((b: Blob) => `blob:nodraw`);
    const bitmapClose = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL: createURL });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() =>
        Promise.resolve({ width: 1024, height: 512, close: bitmapClose }),
      ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    try {
      const result = await decodePreview(blob, false);
      expect(result.original).toBe(true);
      expect(bitmapClose).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("decodePreview_ToBlobCallbackReceivesNull_ReturnsOriginal", async () => {
    const blob = new Blob(["x"], { type: "image/jpeg" });
    const createURL = vi.fn((b: Blob) => `blob:encodefail`);
    const bitmapClose = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL: createURL });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() =>
        Promise.resolve({ width: 1024, height: 512, close: bitmapClose }),
      ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as any);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (callback) => {
        callback(null);
      },
    );
    try {
      const result = await decodePreview(blob, false);
      expect(result.original).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });

  it("decodePreview_CanvasEncodingSucceeds_ReturnsEncodedThumbnailUrl", async () => {
    const blob = new Blob(["x"], { type: "image/jpeg" });
    let urlCounter = 0;
    const createURL = vi.fn((b: Blob) => `blob:${++urlCounter}`);
    const bitmapClose = vi.fn();
    const encodedBlob = new Blob(["encoded"], { type: "image/webp" });
    vi.stubGlobal("URL", { ...URL, createObjectURL: createURL });
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() =>
        Promise.resolve({ width: 1024, height: 512, close: bitmapClose }),
      ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as any);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (callback) => {
        callback(encodedBlob);
      },
    );
    try {
      const result = await decodePreview(blob, false);
      expect(result.original).toBe(false);
      expect(result.url).toMatch(/^blob:/);
      expect(bitmapClose).toHaveBeenCalledOnce();
      // The URL should come from the encoded blob, not the original
      const createCall = createURL.mock.calls.find(
        (call) => call[0] === encodedBlob,
      );
      expect(createCall).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
  });
});
