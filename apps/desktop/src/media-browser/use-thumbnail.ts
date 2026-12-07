import { useEffect, useState } from "react";
import type { MediaItem } from "./model";
import type { ThumbnailCache } from "./thumbnail-cache";
export function useThumbnail(item: MediaItem, cache: ThumbnailCache) {
  const file = item.sourceFile;
  const [result, setResult] = useState<{
    file: File;
    url?: string;
    error?: boolean;
  }>();
  useEffect(() => {
    if (!file) return;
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
  }, [file, cache]);
  if (!file) return { url: item.thumbnail, error: false };
  return result?.file === file ? result : { url: undefined, error: false };
}
