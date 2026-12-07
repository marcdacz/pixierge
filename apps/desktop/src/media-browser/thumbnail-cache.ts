/** Viewport-driven thumbnail work: two decodes at most, with an LRU of idle URLs. */
export class ThumbnailCache {
  private entries = new Map<File, Entry>();
  private queue: Entry[] = [];
  private running = 0;
  constructor(
    private render: (file: File) => Promise<string> = renderThumbnail,
    private revoke: (url: string) => void = URL.revokeObjectURL,
    private capacity = 96,
    private concurrency = 2,
  ) {}
  acquire(file: File) {
    let entry = this.entries.get(file);
    if (!entry) {
      let resolve!: (url: string) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<string>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      entry = { file, users: 0, promise, resolve, reject, started: false };
      this.entries.set(file, entry);
      this.queue.push(entry);
    }
    entry.users++;
    // Map insertion order is the recency order.
    this.entries.delete(file);
    this.entries.set(file, entry);
    this.pump();
    let released = false;
    return {
      promise: entry.promise,
      release: () => {
        if (released) return;
        released = true;
        entry.users--;
        if (!entry.url && !entry.users) this.remove(entry);
        this.trim();
      },
    };
  }
  dispose() {
    for (const entry of this.entries.values()) this.remove(entry);
    this.queue = [];
  }
  private remove(entry: Entry) {
    if (this.entries.get(entry.file) !== entry) return;
    this.entries.delete(entry.file);
    if (entry.url) this.revoke(entry.url);
    if (!entry.started) {
      this.queue = this.queue.filter((job) => job !== entry);
      entry.reject(new DOMException("Thumbnail cancelled", "AbortError"));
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
        .then(() => this.render(entry.file))
        .then(
          (url) => {
            if (this.entries.get(entry.file) !== entry) {
              this.revoke(url);
              entry.reject(
                new DOMException("Thumbnail cancelled", "AbortError"),
              );
            } else {
              entry.url = url;
              entry.resolve(url);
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
}
type Entry = {
  file: File;
  users: number;
  started: boolean;
  url?: string;
  promise: Promise<string>;
  resolve: (url: string) => void;
  reject: (error: unknown) => void;
};
async function renderThumbnail(file: File): Promise<string> {
  // Native downsampling avoids retaining originals as grid image sources.
  const bitmap = await createImageBitmap(file, {
    resizeWidth: 512,
    resizeQuality: "low",
  });
  try {
    const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Thumbnail canvas is unavailable");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (value) =>
          value
            ? resolve(value)
            : reject(new Error("Thumbnail encoding failed")),
        "image/webp",
        0.8,
      ),
    );
    return URL.createObjectURL(blob);
  } finally {
    bitmap.close();
  }
}
