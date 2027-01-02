import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFile, mkdir } from "node:fs/promises";
const run = promisify(execFile);
test("distinct local images keep thumbnail work and scrolling bounded", async ({
  page,
  browser,
}, testInfo) => {
  test.setTimeout(120000);
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--first-folder&viewMode=story",
  );
  await expect(
    page.getByRole("button", { name: "Add your first folder" }),
  ).toBeVisible();
  const fixture = await page.evaluate(async () => {
    // Unique compressed 6MP files. Fixture preparation is outside measured import/scroll time.
    const sources: ImageBitmap[] = [];
    for (let i = 0; i < 12; i++)
      sources.push(
        await createImageBitmap(
          await (await fetch(`/photos/${i}-full.jpg`)).blob(),
        ),
      );
    const files: File[] = [],
      hashes: string[] = [];
    const canvas = document.createElement("canvas");
    canvas.width = 3072;
    canvas.height = 2048;
    const context = canvas.getContext("2d")!;
    for (let i = 0; i < 120; i++) {
      context.drawImage(
        sources[i % sources.length],
        0,
        0,
        canvas.width,
        canvas.height,
      );
      context.fillStyle = `hsl(${(i * 137.5) % 360} 50% 30%)`;
      context.fillRect(0, 1800, 3072, 248);
      context.fillStyle = "white";
      context.font = "96px sans-serif";
      context.fillText(`Local image ${i + 1}`, 80, 1960);
      const blob = await new Promise<Blob>((resolve) =>
        canvas.toBlob((blob) => resolve(blob!), "image/jpeg", 0.9),
      );
      hashes.push(
        Array.from(
          new Uint8Array(
            await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()),
          ),
        )
          .map((n) => n.toString(16).padStart(2, "0"))
          .join(""),
      );
      const file = new File([blob], `local-${String(i).padStart(3, "0")}.jpg`, {
        type: "image/jpeg",
      });
      Object.defineProperty(file, "webkitRelativePath", {
        value: `Performance/${file.name}`,
      });
      files.push(file);
    }
    sources.forEach((source) => source.close());
    (window as any).__localFiles = files;
    return {
      count: files.length,
      unique: new Set(hashes).size,
      totalBytes: files.reduce((n, f) => n + f.size, 0),
      width: canvas.width,
      height: canvas.height,
    };
  });
  expect(fixture.unique).toBe(120);
  const session = await browser.newBrowserCDPSession();
  const rssSamples: number[] = [];
  async function sampleRSS() {
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const { stdout } = await run("ps", [
      "-o",
      "rss=",
      "-p",
      processInfo.map((p) => p.id).join(","),
    ]);
    rssSamples.push(
      stdout
        .trim()
        .split(/\s+/)
        .reduce((n, value) => n + Number(value), 0) * 1024,
    );
  }
  await sampleRSS();
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const heapSamples: number[] = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      await sampleRSS();
      const metrics = await cdp.send("Performance.getMetrics");
      heapSamples.push(
        metrics.metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  let metrics: any;
  try {
    await page.evaluate(() => {
      const w = window as any;
      const source = URL.createObjectURL.bind(URL),
        revoke = URL.revokeObjectURL.bind(URL),
        decode = createImageBitmap;
      w.__perf = {
        active: 0,
        peakDecodes: 0,
        liveThumbnails: new Set<string>(),
        peakURLs: 0,
        inputFrames: [] as number[],
        importStarted: performance.now(),
        firstPreviewMs: null,
      };
      URL.createObjectURL = (blob: Blob) => {
        const url = source(blob);
        if (blob.type === "image/webp") {
          w.__perf.liveThumbnails.add(url);
          w.__perf.peakURLs = Math.max(
            w.__perf.peakURLs,
            w.__perf.liveThumbnails.size,
          );
        }
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        w.__perf.liveThumbnails.delete(url);
        revoke(url);
      };
      w.createImageBitmap = async (
        ...args: Parameters<typeof createImageBitmap>
      ) => {
        w.__perf.active++;
        w.__perf.peakDecodes = Math.max(w.__perf.peakDecodes, w.__perf.active);
        try {
          return await (decode as any)(...args);
        } finally {
          w.__perf.active--;
        }
      };
      document.addEventListener(
        "load",
        (e) => {
          if (
            (e.target as HTMLElement).matches?.(".thumbnail img") &&
            w.__perf.firstPreviewMs === null
          )
            w.__perf.firstPreviewMs =
              performance.now() - w.__perf.importStarted;
        },
        true,
      );
      document.addEventListener(
        "pointerdown",
        () => {
          const start = performance.now();
          requestAnimationFrame(() =>
            w.__perf.inputFrames.push(performance.now() - start),
          );
        },
        true,
      );
      const transfer = new DataTransfer();
      w.__localFiles.forEach((file: File) => transfer.items.add(file));
      const input =
        document.querySelector<HTMLInputElement>('input[type="file"]')!;
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await expect(page.getByText("120 images", { exact: true })).toBeVisible();
    await expect
      .poll(() =>
        page
          .locator(".thumbnail img")
          .first()
          .evaluate((img: HTMLImageElement) => img.naturalWidth),
      )
      .toBeGreaterThan(0);
    metrics = await page.evaluate(async () => {
      const grid = document.querySelector<HTMLElement>(".grid-scroll")!;
      const times: number[] = [];
      let previous = performance.now(),
        maxMounted = 0;
      for (let frame = 0; frame < 180; frame++) {
        await new Promise<void>((resolve) =>
          requestAnimationFrame((now) => {
            times.push(now - previous);
            previous = now;
            resolve();
          }),
        );
        const progress = frame < 90 ? frame / 89 : (179 - frame) / 89;
        grid.scrollTop = progress * (grid.scrollHeight - grid.clientHeight);
        maxMounted = Math.max(
          maxMounted,
          grid.querySelectorAll(".image-tile").length,
        );
      }
      times.shift();
      times.sort((a, b) => a - b);
      return {
        frameP50Ms: times[Math.floor(times.length * 0.5)],
        frameP95Ms: times[Math.floor(times.length * 0.95)],
        maxFrameMs: times.at(-1),
        maxMounted,
      };
    });
    await page.getByRole("button", { name: "Select", exact: true }).click();
    await page.getByRole("button", { name: "Select all" }).click();
    await expect(
      page.getByRole("heading", { name: "120 selected" }),
    ).toBeVisible();
    const result = await page.evaluate(() => {
      const p = (window as any).__perf;
      return {
        peakDecodes: p.peakDecodes,
        peakThumbnailURLs: p.peakURLs,
        firstPreviewMs: p.firstPreviewMs,
        inputToNextFrameMs: p.inputFrames,
        thumbnailWidths: Array.from(
          document.querySelectorAll<HTMLImageElement>(".thumbnail img"),
        ).map((img) => img.naturalWidth),
      };
    });
    metrics = { ...metrics, ...result };
  } finally {
    sampling = false;
    await sampler;
  }
  const budgets = {
    peakDecodes: 2,
    peakThumbnailURLs: 98,
    thumbnailWidth: 512,
    mountedExclusive: 80,
  };
  const report = {
    check: "thumbnail-performance",
    budgets,
    measuredAt: new Date().toISOString(),
    browser: browser.version(),
    viewport: page.viewportSize(),
    fixture,
    ...metrics,
    rssBaselineBytes: rssSamples[0],
    rssPeakSampledBytes: Math.max(...rssSamples),
    rssSampleIntervalMs: 100,
    jsHeapPeakSampledBytes: Math.max(...heapSamples),
    limits:
      "Local headless Chromium on this machine; 120 unique synthetic 6MP JPEGs derived from 12 source photos. RSS aggregates Chromium processes and is sampled, not an exact peak. JS heap excludes decoded image memory. Input metric is pointer handler to next animation frame, not INP. Frame timings are observations, not a cross-device FPS guarantee.",
  };
  await mkdir("../../.devloop/frontend-shell/evidence", { recursive: true });
  await writeFile(
    "../../.devloop/frontend-shell/evidence/performance.json",
    JSON.stringify(report, null, 2),
  );
  const output = process.env.PX_PERFORMANCE_REPORT;
  if (output) await writeFile(output, JSON.stringify(report, null, 2));
  await testInfo.attach("performance", {
    body: JSON.stringify(report, null, 2),
    contentType: "application/json",
  });
  expect(metrics.peakDecodes).toBeGreaterThan(0);
  expect(metrics.peakDecodes).toBeLessThanOrEqual(budgets.peakDecodes);
  expect(metrics.peakThumbnailURLs).toBeLessThanOrEqual(
    budgets.peakThumbnailURLs,
  );
  expect(metrics.thumbnailWidths.length).toBeGreaterThan(0);
  expect(Math.max(...metrics.thumbnailWidths)).toBeLessThanOrEqual(
    budgets.thumbnailWidth,
  );
  expect(metrics.maxMounted).toBeLessThan(budgets.mountedExclusive);
});
