import { describe, expect, it, vi } from "vitest";
import {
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
  it("names the display formats and refuses RAW locally", () => {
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
  });
});

describe("preview cache", () => {
  it("reads an item once even when two tiles ask together", async () => {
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

  it("never reads a RAW item", async () => {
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

  it("keeps two reads in flight and starts the third when one finishes", async () => {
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

  it("revokes the least recently used rendered URL past capacity", async () => {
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

  it("gives the viewer the original bytes, not the downscaled thumbnail", async () => {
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

  it("revokes an original-backed URL when its last lease ends", async () => {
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
});
