import { describe, expect, it } from "vitest";
import {
  availabilityBanner,
  createMockCatalog,
  fixtureItems,
  fixtureRoots,
  pickStartupRoot,
  scanBanner,
  type CatalogAdapter,
  type CatalogStatus,
  type ScanFrame,
  type ScanTerminal,
} from "./mock-catalog";
import { retryFailureBanner, retryResultApplies } from "./session-rules";

const status: CatalogStatus = {
  status: "ok",
  store: { state: "ready", schemaVersion: 1 },
  capabilities: { fileActions: false, multipleRoots: true },
  roots: [
    {
      sourceId: "src-first",
      displayName: "Pictures",
      rootFolderId: "fld-first",
      availability: "available",
      scanState: "completed",
      revision: 1,
      folderCount: 1,
      itemCount: 2,
      lastScan: null,
    },
    {
      sourceId: "src-second",
      displayName: "Books",
      rootFolderId: "fld-second",
      availability: "available",
      scanState: "completed",
      revision: 1,
      folderCount: 1,
      itemCount: 1,
      lastScan: null,
    },
  ],
};

function nextTerminal(adapter: CatalogAdapter): Promise<ScanTerminal> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("no terminal scan frame")),
      4000,
    );
    const unsubscribe = adapter.subscribeScan((frame: ScanFrame) => {
      if (frame.kind !== "terminal") return;
      clearTimeout(timer);
      unsubscribe();
      resolve(frame);
    });
  });
}

describe("startup restore order", () => {
  it("restores the last viewed registered library", () => {
    expect(pickStartupRoot(status, "src-second")?.displayName).toBe("Books");
  });

  it("falls back to the first registered library", () => {
    expect(pickStartupRoot(status, null)?.displayName).toBe("Pictures");
    expect(pickStartupRoot(status, "src-removed")?.displayName).toBe("Pictures");
  });

  it("returns null when no library is registered", () => {
    expect(pickStartupRoot({ ...status, roots: [] }, "src-first")).toBeNull();
    expect(
      pickStartupRoot({ ...status, status: "recoveryRequired" }, "src-first"),
    ).toBeNull();
  });
});

describe("unavailable library copy", () => {
  it("keeps the last known name and offers a different action per state", () => {
    const denied = availabilityBanner({
      ...status.roots[0],
      availability: "denied",
    });
    const missing = availabilityBanner({
      ...status.roots[0],
      availability: "missing",
    });
    expect(denied?.title).toContain("needs access again");
    expect(denied?.action).toBe("Choose folder again");
    expect(missing?.title).toContain("moved");
    expect(missing?.action).toBe("Find folder");
    expect(denied?.detail).toBe("Showing the last known items.");
    expect(availabilityBanner(status.roots[0])).toBeNull();
  });
});

describe("interrupted import copy", () => {
  const interruptedRoot = {
    ...status.roots[0],
    scanState: "interrupted" as const,
    itemCount: 100,
    lastScan: { id: "scan-9", state: "interrupted" as const, finishedAt: null },
  };
  const interrupted = scanBanner(interruptedRoot);

  it("only says the import was interrupted, with persisted item count and no total", () => {
    expect(interrupted?.title).toBe("Import was interrupted.");
    expect(interrupted?.detail).toBe("100 images indexed.");
    expect(interrupted?.action).toBe("Retry import");
  });

  it("never shows a total, estimate or percentage", () => {
    const copy = `${interrupted?.title} ${interrupted?.detail}`.toLowerCase();
    for (const word of ["250", " of ", "%", "percent", "remaining", "about", "estimate", "left"]) {
      expect(copy).not.toContain(word);
    }
  });

  it("does not read scan counters from lastScan", () => {
    expect(Object.keys(interruptedRoot.lastScan).sort()).toEqual([
      "finishedAt",
      "id",
      "state",
    ]);
    expect(scanBanner({ ...interruptedRoot, itemCount: 0 })?.detail).toBe(
      "Retry to finish importing.",
    );
    for (const root of fixtureRoots()) {
      if (!root.lastScan) continue;
      expect(Object.keys(root.lastScan).sort()).toEqual([
        "finishedAt",
        "id",
        "state",
      ]);
    }
  });

  it("shows live scan counters only while a scan event reports them", () => {
    const runningRoot = {
      ...status.roots[0],
      scanState: "running" as const,
      itemCount: 60,
      lastScan: { id: "scan-10", state: "running" as const, finishedAt: null },
    };
    expect(scanBanner(runningRoot)?.title).toBe("Importing images…");
    expect(
      scanBanner(runningRoot, {
        jobId: "job-1",
        sourceId: status.roots[0].sourceId,
        runId: "run-1",
        seq: 2,
        itemsAdded: 60,
        itemsSeen: 250,
      })?.title,
    ).toBe("Importing images — 60 of 250 indexed.");
    expect(
      scanBanner(runningRoot, {
        jobId: "job-1",
        sourceId: "src-other",
        runId: "run-1",
        seq: 2,
        itemsAdded: 60,
        itemsSeen: 250,
      })?.title,
    ).toBe("Importing images…");
  });
});

describe("cancel import", () => {
  it("offers Cancel only while a job frame is known", () => {
    const runningRoot = {
      ...status.roots[0],
      scanState: "running" as const,
      itemCount: 60,
      lastScan: { id: "scan-10", state: "running" as const, finishedAt: null },
    };
    expect(scanBanner(runningRoot)?.cancel).toBeNull();
    const live = {
      jobId: "job-1",
      sourceId: runningRoot.sourceId,
      runId: "run-1",
      seq: 2,
      itemsAdded: 60,
      itemsSeen: 250,
    };
    expect(scanBanner(runningRoot, live)?.cancel).toEqual({
      label: "Cancel import",
      disabled: false,
    });
  });

  it("disables the control and keeps its counters while stopping", () => {
    const runningRoot = {
      ...status.roots[0],
      scanState: "running" as const,
      itemCount: 100,
      lastScan: { id: "scan-10", state: "running" as const, finishedAt: null },
    };
    const banner = scanBanner(
      runningRoot,
      {
        jobId: "job-1",
        sourceId: runningRoot.sourceId,
        runId: "run-1",
        seq: 4,
        itemsAdded: 100,
        itemsSeen: 160,
      },
      true,
    );
    expect(banner?.title).toBe("Cancelling…");
    expect(banner?.detail).toBe("100 images indexed.");
    expect(banner?.cancel).toEqual({ label: "Cancel import", disabled: true });
    expect(banner?.pending).toBe(true);
  });

  it("reports a cancelled run with committed counts and offers Retry", () => {
    const cancelled = scanBanner({
      ...status.roots[0],
      scanState: "cancelled" as const,
      itemCount: 100,
      lastScan: {
        id: "scan-11",
        state: "cancelled" as const,
        finishedAt: "2026-12-12T02:14:11Z",
      },
    });
    expect(cancelled?.title).toBe("Import cancelled.");
    expect(cancelled?.detail).toBe("100 images indexed.");
    expect(cancelled?.action).toBe("Retry import");
    expect(cancelled?.cancel).toBeUndefined();
    expect(cancelled?.pending).toBeFalsy();
  });

  it("stops a live job at the batch boundary and keeps committed rows", async () => {
    const adapter = createMockCatalog("interrupted", {
      latencyMs: 1,
      retryingMs: 1,
      scanTickMs: 5,
      cancelLatencyMs: 5,
    });
    const before = await adapter.items("fld-bulk-root");
    expect(before.length).toBe(100);
    const beforeIds = before.map((item) => item.id);

    const terminal = nextTerminal(adapter);
    let resolveProgress!: (frame: ScanFrame) => void;
    const progressSeen = new Promise<ScanFrame>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("no progress frame")),
        4000,
      );
      resolveProgress = (frame) => {
        clearTimeout(timer);
        resolve(frame);
      };
    });
    const unsubscribeProgress = adapter.subscribeScan((entry) => {
      if (entry.kind !== "progress") return;
      unsubscribeProgress();
      resolveProgress(entry);
    });
    const started = await adapter.startScan("src-bulk");
    const frame = await progressSeen;
    expect(frame.kind).toBe("progress");

    const cancel = await adapter.cancelScan(started.jobId);
    expect(cancel).toEqual({ status: "cancelling", jobId: started.jobId });
    // A second cancel cannot name a job twice.
    expect((await adapter.cancelScan(started.jobId)).status).toBe("notRunning");

    const finished = await terminal;
    expect(finished.state).toBe("cancelled");
    expect(finished.reason).toBe("cancelled");
    expect(finished.errorCode).toBe("SCAN_CANCELLED");
    expect(finished.itemsAdded).toBeGreaterThan(100);

    const after = await adapter.status();
    expect(after.roots[0].scanState).toBe("cancelled");
    expect(after.roots[0].itemCount).toBe(finished.itemsAdded);
    const rows = await adapter.items("fld-bulk-root");
    expect(rows.length).toBe(finished.itemsAdded);
    // Retained rows keep their identity: nothing is renumbered or removed.
    expect(rows.slice(0, 100).map((item) => item.id)).toEqual(beforeIds);
  });

  it("answers notRunning for a job this session never saw", async () => {
    const adapter = createMockCatalog("cancelled", { latencyMs: 1 });
    expect(await adapter.cancelScan("job-missing")).toEqual({
      status: "notRunning",
      jobId: "job-missing",
    });
  });

  it("retries a cancelled import for a new job and completes to the total", async () => {
    const adapter = createMockCatalog("cancelled", {
      latencyMs: 1,
      retryingMs: 1,
      scanTickMs: 1,
      cancelLatencyMs: 1,
    });
    const startedBefore = await adapter.status();
    expect(startedBefore.roots[0].scanState).toBe("cancelled");
    const beforeIds = (await adapter.items("fld-bulk-root")).map((item) => item.id);

    const terminal = nextTerminal(adapter);
    const started = await adapter.startScan("src-bulk");
    expect(started.jobId).toBeTruthy();
    const finished = await terminal;
    expect(finished.state).toBe("completed");
    expect(finished.itemsAdded).toBe(250);

    const after = await adapter.status();
    expect(after.roots[0].scanState).toBe("completed");
    expect(after.roots[0].itemCount).toBe(250);
    const rows = await adapter.items("fld-bulk-root");
    expect(rows.length).toBe(250);
    expect(rows.slice(0, 100).map((item) => item.id)).toEqual(beforeIds);
    expect(new Set(rows.map((item) => item.id)).size).toBe(250);
  });
});

describe("fixture adapter", () => {
  it("keeps items and counts readable while a library is unavailable", async () => {
    const adapter = createMockCatalog("permissionDenied");
    const catalog = await adapter.status();
    expect(catalog.roots[0].availability).toBe("denied");
    const items = await adapter.items("fld-pictures-root");
    expect(items.length).toBe(6);
  });

  it("exposes a cancelled fixture with retained committed rows", async () => {
    const adapter = createMockCatalog("cancelled");
    const catalog = await adapter.status();
    expect(catalog.roots[0].scanState).toBe("cancelled");
    expect(catalog.roots[0].itemCount).toBe(100);
    expect((await adapter.items("fld-bulk-root")).length).toBe(100);
  });

  it("rejects an overlapping folder and keeps the existing library", async () => {
    const adapter = createMockCatalog("twoLibraries");
    const result = await adapter.addFolder("/Users/marcdacz");
    expect("code" in result && result.code).toBe("SOURCE_OVERLAPS");
    expect("code" in result && result.retryable).toBe(false);
    expect("code" in result ? result.conflict?.displayName : "").toBe("Pictures");
    const after = await adapter.status();
    expect(after.roots.map((root) => root.displayName)).toEqual(["Pictures", "Books"]);
  });

  it("uses no File objects or blob URLs in fixtures", () => {
    for (const item of fixtureItems()) {
      expect(Object.keys(item)).not.toContain("sourceFile");
      for (const value of Object.values(item)) {
        expect(String(value)).not.toContain("blob:");
      }
    }
  });
});

describe("retry scoping and copy", () => {
  it("applies a late result only while the originating folder is still shown", () => {
    expect(retryResultApplies("fld-bulk-root", "fld-bulk-root")).toBe(true);
    expect(retryResultApplies("fld-bulk-root", "fld-books-root")).toBe(false);
    expect(retryResultApplies("fld-bulk-root", null)).toBe(false);
    expect(retryResultApplies(null, null)).toBe(false);
  });

  it("keeps one concise action and no auto retry", () => {
    const banner = retryFailureBanner("The import couldn't start. Try again.");
    expect(banner.title).toBe("The import couldn't start. Try again.");
    expect(banner.detail).toBe("Your library still shows the indexed images.");
    expect(banner.action).toBe("Try again");
  });
});

describe("explicit retry only", () => {
  it("fails the first retry, keeps committed state, then succeeds", async () => {
    const adapter = createMockCatalog("interrupted", {
      latencyMs: 1,
      retryingMs: 1,
      scanTickMs: 1,
      failFirstRetry: true,
    });
    await expect(adapter.startScan("src-bulk")).rejects.toThrow(
      "The import couldn't start. Try again.",
    );
    const failed = await adapter.status();
    expect(failed.roots[0].scanState).toBe("interrupted");
    expect(failed.roots[0].itemCount).toBe(100);
    expect((await adapter.items("fld-bulk-root")).length).toBe(100);

    const terminal = nextTerminal(adapter);
    await adapter.startScan("src-bulk");
    const finished = await terminal;
    expect(finished.itemsAdded).toBe(250);
    const completed = await adapter.status();
    expect(completed.roots[0].scanState).toBe("completed");
    expect(completed.roots[0].itemCount).toBe(250);
  });

  it("refuses to rebuild a healthy store", async () => {
    const adapter = createMockCatalog("twoLibraries", { latencyMs: 1 });
    await expect(adapter.rebuild()).rejects.toThrow(
      "The library store is healthy.",
    );
    expect((await adapter.status()).status).toBe("ok");
  });

  it("rebuilds only when recovery was required", async () => {
    const adapter = createMockCatalog("recovery", { latencyMs: 1 });
    const status = await adapter.rebuild();
    expect(status.status).toBe("ok");
    expect(status.roots).toEqual([]);
  });
});
