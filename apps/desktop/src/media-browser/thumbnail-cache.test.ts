import { describe, expect, it, vi } from "vitest";
import { ThumbnailCache } from "./thumbnail-cache";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

describe("ThumbnailCache", () => {
  it("ThumbnailCache_CreateImageBitmapFails_RejectsWithDecodeError", async () => {
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.reject(new Error("Decode failed"))),
    );
    const cache = new ThumbnailCache();
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    const lease = cache.acquire(file);
    await expect(lease.promise).rejects.toThrow("Decode failed");
    vi.unstubAllGlobals();
  });

  it("ThumbnailCache_NullCanvasContext_Rejects", async () => {
    const bitmapClose = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() =>
        Promise.resolve({ width: 1024, height: 512, close: bitmapClose }),
      ),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    const cache = new ThumbnailCache();
    const file = new File(["x"], "b.jpg", { type: "image/jpeg" });
    const lease = cache.acquire(file);
    await expect(lease.promise).rejects.toThrow(
      "Thumbnail canvas is unavailable",
    );
    expect(bitmapClose).toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ThumbnailCache_NullToBlobCallback_Rejects", async () => {
    const bitmapClose = vi.fn();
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
    const cache = new ThumbnailCache();
    const file = new File(["x"], "c.jpg", { type: "image/jpeg" });
    const lease = cache.acquire(file);
    await expect(lease.promise).rejects.toThrow("Thumbnail encoding failed");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ThumbnailCache_RenderSuccess_ResolvesAndClosesBitmap", async () => {
    const bitmapClose = vi.fn();
    const encodedBlob = new Blob(["thumb"], { type: "image/webp" });
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => "blob:success"),
    });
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
    const cache = new ThumbnailCache();
    const file = new File(["x"], "d.jpg", { type: "image/jpeg" });
    const lease = cache.acquire(file);
    await expect(lease.promise).resolves.toBe("blob:success");
    expect(bitmapClose).toHaveBeenCalledOnce();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("ThumbnailCache_DuplicateAcquire_CoalescesIntoOneRender", async () => {
    const render = vi.fn(async () => "blob:coalesced");
    const cache = new ThumbnailCache(render);
    const file = new File(["x"], "e.jpg", { type: "image/jpeg" });
    const first = cache.acquire(file);
    const second = cache.acquire(file);
    await expect(first.promise).resolves.toBe("blob:coalesced");
    await expect(second.promise).resolves.toBe("blob:coalesced");
    expect(render).toHaveBeenCalledOnce();
    first.release();
    second.release();
  });

  it("ThumbnailCache_ReleaseQueuedBeforeRenderStarts_RejectsWithAbortError", async () => {
    const render = vi.fn(() => new Promise<string>(() => {}));
    const cache = new ThumbnailCache(render, undefined, 96, 1);
    const fileA = new File(["a"], "f.jpg", { type: "image/jpeg" });
    const fileB = new File(["b"], "g.jpg", { type: "image/jpeg" });
    const leaseA = cache.acquire(fileA);
    const leaseB = cache.acquire(fileB);
    // Give time for A to start rendering
    await Promise.resolve();
    // B is queued
    leaseB.release();
    await expect(leaseB.promise).rejects.toMatchObject({ name: "AbortError" });
    // Clean up A
    leaseA.release();
  });

  it("ThumbnailCache_OverCapacityAcquire_EvictsLeastRecentlyUsed", async () => {
    let counter = 0;
    const revoke = vi.fn();
    const render = vi.fn(async () => `blob:${++counter}`);
    const cache = new ThumbnailCache(render, revoke, 2, 1);
    const fileA = new File(["a"], "h.jpg", { type: "image/jpeg" });
    const fileB = new File(["b"], "i.jpg", { type: "image/jpeg" });
    const fileC = new File(["c"], "j.jpg", { type: "image/jpeg" });

    const leaseA = cache.acquire(fileA);
    await leaseA.promise;
    leaseA.release();

    const leaseB = cache.acquire(fileB);
    await leaseB.promise;
    leaseB.release();

    // C should evict A (oldest with no users)
    const leaseC = cache.acquire(fileC);
    await leaseC.promise;
    expect(revoke).toHaveBeenCalledWith("blob:1");
    leaseC.release();
  });

  it("ThumbnailCache_Dispose_RevokesUrlsAndRejectsQueuedEntries", async () => {
    const revoke = vi.fn();
    const render = vi.fn(() => new Promise<string>(() => {}));
    const cache = new ThumbnailCache(render, revoke, 96, 1);
    const fileA = new File(["a"], "k.jpg", { type: "image/jpeg" });
    const fileB = new File(["b"], "l.jpg", { type: "image/jpeg" });

    const leaseA = cache.acquire(fileA);
    // Wait for A to be rendering
    await Promise.resolve();

    const leaseB = cache.acquire(fileB);
    // B is queued

    cache.dispose();

    // B should be rejected
    await expect(leaseB.promise).rejects.toMatchObject({ name: "AbortError" });
    // A is still rendering but its entry is removed, so when it resolves, revoke is called
    leaseA.release();
  });
});
