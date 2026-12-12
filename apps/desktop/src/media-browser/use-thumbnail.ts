import { useEffect, useState } from "react";
import type { MediaItem } from "./model";
import type { ThumbnailCache } from "./thumbnail-cache";
import type { PreviewCache } from "./catalog-preview";
import { CatalogError } from "./catalog-bridge";

type ThumbnailState = {
  file?: File;
  previewId?: string;
  url?: string;
  error?: boolean;
  /** Approved error code for catalog previews (`PREVIEW_UNSUPPORTED`, ...). */
  reason?: string;
};

export function useThumbnail(
  item: MediaItem,
  cache: ThumbnailCache,
  previewCache?: PreviewCache,
) {
  const file = item.sourceFile;
  const previewId = item.previewId;
  const [result, setResult] = useState<ThumbnailState>();
  useEffect(() => {
    if (file) {
      let live = true;
      const lease = cache.acquire(file);
      lease.promise.then(
        (url) => {
          if (live) setResult({ file, url });
        },
        () => {
          if (live) setResult({ file, error: true });
        },
      );
      return () => {
        live = false;
        lease.release();
      };
    }
    if (previewId && previewCache) {
      let live = true;
      const lease = previewCache.acquire({
        id: previewId,
        extension: item.extension,
      });
      lease.promise.then(
        (url) => {
          if (live) setResult({ previewId, url });
        },
        (error) => {
          if (!live) return;
          setResult({
            previewId,
            error: true,
            reason:
              error instanceof CatalogError ? error.code : "PREVIEW_FAILED",
          });
        },
      );
      return () => {
        live = false;
        lease.release();
      };
    }
  }, [file, previewId, item.extension, cache, previewCache]);
  if (!file && !previewId) return { url: item.thumbnail, error: false };
  const current = file
    ? result?.file === file
    : result?.previewId === previewId;
  return current && result ? result : { url: undefined, error: false };
}
