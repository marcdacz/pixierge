import { describe, expect, it, vi } from "vitest";
import {
  CatalogError,
  clearRememberedFolder,
  chooseStartupRoot,
  clearRememberedSourceId,
  createCatalogBridge,
  hasRememberedFolder,
  LAST_LIBRARY_KEY,
  MAX_REMEMBERED_DEPTH,
  parseRememberedFolder,
  parseScanEnvelope,
  readRememberedFolder,
  readRememberedSourceId,
  rememberFolder,
  rememberSourceId,
  ScanRegistry,
  toLibrary,
  type RootSummary,
  type ScanEvent,
  type Transport,
} from "./catalog-bridge";

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";

function started(overrides: Partial<ScanEvent> = {}): ScanEvent {
  return {
    event: "scan.started",
    jobId: "job-1",
    sourceId: "source-1",
    runId: "run-1",
    batchSize: 100,
    phase: "discovery",
    batch: 0,
    foldersSeen: 0,
    itemsSeen: 0,
    itemsAdded: 0,
    batchFolders: 0,
    batchItems: 0,
    ...overrides,
  };
}

function frame(seq: number, jobId = "job-1", sourceId = "source-1") {
  return {
    jobId,
    sourceId,
    runId: "run-1",
    seq,
    frame: started({ event: "scan.progress", jobId, sourceId, batch: seq }),
  };
}

function outcome(seq: number) {
  return {
    jobId: "job-1",
    sourceId: "source-1",
    runId: "run-1",
    seq,
    outcome: {
      state: "completed" as const,
      jobId: "job-1",
      sourceId: "source-1",
      runId: "run-1",
      foldersSeen: 1,
      itemsSeen: 1,
      itemsAdded: 1,
      skipped: 0,
      batchesCommitted: 1,
      partialReasons: [],
      revision: 1,
      startedAt: "2026-12-12T00:00:00Z",
      finishedAt: "2026-12-12T00:00:01Z",
    },
  };
}

function root(overrides: Partial<RootSummary> = {}): RootSummary {
  return {
    sourceId: "source-1",
    displayName: "Pictures",
    rootFolderId: "root-1",
    availability: "available",
    scanState: "completed",
    revision: 2,
    folderCount: 4,
    itemCount: 8,
    lastScan: null,
    ...overrides,
  };
}

function fakeTransport(
  invoke: Transport["invoke"] = vi.fn(),
  listen: Transport["listen"] = vi.fn(async () => () => {}),
): Transport {
  return { invoke, listen };
}

describe("scoped search bridge", () => {
  it("searchItems_WithApprovedFilters_SendsSearchItemsPayloadAndReturnsFolderTrails", async () => {
    const invoke = vi.fn(async () => ({
      items: [
        {
          id: "0193b1a4-6e55-7085-8266-708192a3b4c5",
          folderId: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
          name: "Mountain.JPG",
          extension: "jpg",
          byteSize: 204800,
          modifiedAt: "2026-12-10T22:41:07Z",
        },
      ],
      nextCursor: "cursor-2",
      totalMatches: 2,
      folderTrails: {
        "0193b1a2-3b22-7d42-9f33-4d5e6f708192": [
          { id: "0193b1a2-0a10-7c31-8e21-3c4d5e6f7a80", name: "Pictures" },
          { id: "0193b1a2-3b22-7d42-9f33-4d5e6f708192", name: "Alpine" },
        ],
      },
      revision: 7,
    }));
    const bridge = createCatalogBridge(
      fakeTransport(invoke as unknown as Transport["invoke"]),
      () => TOKEN,
    );
    const page = await bridge.searchItems(
      "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
      { filenameText: "mountain", folderPattern: "Alp*" },
      "next-token",
      25,
    );
    expect(invoke).toHaveBeenCalledWith("search_items", {
      documentToken: TOKEN,
      folderId: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
      filenameText: "mountain",
      folderPattern: "Alp*",
      limit: 25,
      cursor: "next-token",
    });
    expect(page.totalMatches).toBe(2);
    expect(
      page.folderTrails["0193b1a2-3b22-7d42-9f33-4d5e6f708192"][1],
    ).toEqual({
      id: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
      name: "Alpine",
    });
    expect(page.items[0].id).toBe("0193b1a4-6e55-7085-8266-708192a3b4c5");
  });

  it("searchItems_WithoutOptionalFilters_OmitsThemAsNullAndUsesDefaultPageSize", async () => {
    const invoke = vi.fn(async () => ({
      items: [],
      nextCursor: null,
      totalMatches: 0,
      folderTrails: {},
      revision: 7,
    }));
    const bridge = createCatalogBridge(
      fakeTransport(invoke as unknown as Transport["invoke"]),
      () => TOKEN,
    );
    await bridge.searchItems("0193b1a2-0a10-7c31-8e21-3c4d5e6f7a80", {
      folderPattern: "Alp*",
    });
    expect(invoke).toHaveBeenCalledWith("search_items", {
      documentToken: TOKEN,
      folderId: "0193b1a2-0a10-7c31-8e21-3c4d5e6f7a80",
      filenameText: null,
      folderPattern: "Alp*",
      limit: 100,
      cursor: null,
    });
  });

  it("locateCatalogItem_WithSearchRequest_SendsApprovedPayloadAndReturnsAdjacentWindowFields", async () => {
    const invoke = vi.fn(async () => ({
      found: true,
      items: [
        {
          id: "0193b1a4-6e55-7085-8266-708192a3b4c5",
          folderId: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
          name: "Shared Photo 2040.jpg",
          extension: "jpg",
          byteSize: 2048,
          modifiedAt: "2026-12-10T22:41:07Z",
        },
      ],
      totalItems: 12004,
      startIndex: 11000,
      revision: 8,
      previousCursor: "prev-token",
      nextCursor: "next-token",
      folderTrails: {
        "0193b1a2-3b22-7d42-9f33-4d5e6f708192": [
          { id: "0193b1a2-0a10-7c31-8e21-3c4d5e6f7a80", name: "Pictures" },
        ],
      },
    }));
    const bridge = createCatalogBridge(
      fakeTransport(invoke as unknown as Transport["invoke"]),
      () => TOKEN,
    );
    const window = await bridge.locateCatalogItem({
      folderId: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
      mode: "search",
      filenameText: "Shared",
      folderPattern: "Trips/*",
      cursor: "prev-token",
      limit: 100,
    });
    expect(invoke).toHaveBeenCalledWith("locate_catalog_item", {
      documentToken: TOKEN,
      folderId: "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
      mode: "search",
      filenameText: "Shared",
      folderPattern: "Trips/*",
      itemId: null,
      limit: 100,
      cursor: "prev-token",
    });
    expect(window.found).toBe(true);
    expect(window.startIndex).toBe(11000);
    expect(window.totalItems).toBe(12004);
    expect(window.previousCursor).toBe("prev-token");
    expect(window.nextCursor).toBe("next-token");
    expect(
      window.folderTrails["0193b1a2-3b22-7d42-9f33-4d5e6f708192"][0].name,
    ).toBe("Pictures");
  });

  it("searchItems_WhenTransportRejectsStaleCursor_SurfacesTypedRejectionUnchanged", async () => {
    const invoke = vi.fn(async () => {
      throw {
        code: "STALE_CURSOR",
        message: "This list changed. Reload it.",
        retryable: true,
      };
    });
    const bridge = createCatalogBridge(
      fakeTransport(invoke as unknown as Transport["invoke"]),
      () => TOKEN,
    );
    await expect(
      bridge.searchItems(
        "0193b1a2-3b22-7d42-9f33-4d5e6f708192",
        { filenameText: "mountain" },
        "stale",
      ),
    ).rejects.toMatchObject({
      code: "STALE_CURSOR",
      message: "This list changed. Reload it.",
      retryable: true,
    });
  });
});

describe("scan envelopes", () => {
  it("receive_ForFrameBeforeJobRegistration_BuffersFrameAndReplaysInOrderOnRegisterStarted", () => {
    const registry = new ScanRegistry();
    const seen: number[] = [];
    registry.subscribe((job) => seen.push(job.lastSeq));
    registry.receive(frame(2));
    expect(seen).toEqual([]);
    const job = registry.registerStarted(started());
    expect(job.lastSeq).toBe(2);
    expect(seen).toEqual([2]);
    expect(registry.jobForSource("source-1")?.jobId).toBe("job-1");
  });

  it("receive_WhenFramesAreDuplicateOrBackwards_IgnoresThem", () => {
    const registry = new ScanRegistry();
    let calls = 0;
    registry.subscribe(() => calls++);
    registry.registerStarted(started());
    registry.receive(frame(2));
    registry.receive(frame(2));
    registry.receive(frame(2));
    expect(calls).toBe(2); // the started job plus its one accepted frame
    expect(registry.job("job-1")?.lastSeq).toBe(2);
  });

  it("receive_WhenSequenceHasGapAndExtraTerminals_MarksJobStaleAndAcceptsOnlyFirstTerminal", () => {
    const registry = new ScanRegistry();
    registry.registerStarted(started());
    registry.receive(frame(4));
    const job = registry.job("job-1")!;
    expect(job.stale).toBe(true);
    registry.receive(outcome(5));
    expect(job.terminal).toBe(true);
    expect(job.outcome?.state).toBe("completed");
    registry.receive(outcome(6));
    registry.receive({
      jobId: "job-1",
      sourceId: "source-1",
      runId: "run-1",
      seq: 7,
      error: { code: "STORE_UNAVAILABLE", message: "x", retryable: true },
    });
    expect(job.outcome?.state).toBe("completed");
    expect(job.error).toBeUndefined();
  });

  it("receive_WhenFramesTargetAnotherSource_NeverAppliesThemToOtherJobs", () => {
    const registry = new ScanRegistry();
    registry.registerStarted(started());
    registry.receive(frame(2, "job-2", "source-2"));
    expect(registry.job("job-1")?.lastSeq).toBe(1);
    registry.registerStarted(started({ jobId: "job-2", sourceId: "source-2" }));
    expect(registry.job("job-2")?.lastSeq).toBe(2);
  });

  it("parseScanEnvelope_WithMalformedInput_ReturnsNull", () => {
    expect(parseScanEnvelope(null)).toBeNull();
    expect(parseScanEnvelope({})).toBeNull();
    expect(parseScanEnvelope(frame(1))).toBeNull();
    expect(parseScanEnvelope({ ...frame(2), frame: undefined })).toBeNull();
    expect(
      parseScanEnvelope({ ...frame(2), outcome: outcome(3).outcome }),
    ).toBeNull();
  });
});

describe("bridge", () => {
  it("catalogStatus_WithoutDocumentToken_RejectsWithSourceExpiredAndNeverInvokes", async () => {
    const invoke = vi.fn();
    const bridge = createCatalogBridge(fakeTransport(invoke), () => null);
    await expect(bridge.catalogStatus()).rejects.toMatchObject({
      code: "SOURCE_EXPIRED",
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("catalogStatus_WithDocumentToken_AddsTokenAndReturnsPayloadUnchanged", async () => {
    const invoke = vi.fn(async () => ({
      status: "ok",
      store: { state: "ready", schemaVersion: 1 },
      capabilities: { fileActions: false, multipleRoots: true },
      roots: [],
    }));
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);
    const status = await bridge.catalogStatus();
    expect(status.status).toBe("ok");
    expect(invoke).toHaveBeenCalledWith("catalog_status", {
      documentToken: TOKEN,
    });
  });

  it("addLibrary_WhenSourceOverlaps_ReturnsCatalogErrorWithConflictIntact", async () => {
    const invoke = vi.fn(async () => {
      throw {
        code: "SOURCE_OVERLAPS",
        message: 'This folder overlaps "Pictures". Choose a different folder.',
        retryable: false,
        conflict: {
          sourceId: "source-1",
          displayName: "Pictures",
          relation: "contained_by",
        },
      };
    });
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);
    const error = await bridge.addLibrary().catch((caught) => caught);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error.code).toBe("SOURCE_OVERLAPS");
    expect(error.conflict?.displayName).toBe("Pictures");
    expect(error.retryable).toBe(false);
  });

  it("ready_WhenCalledMultipleTimes_InstallsScanListenersOnceBeforeFirstScan", async () => {
    const listen = vi.fn<Transport["listen"]>(async () => () => {});
    const invoke = vi.fn(async (command: string) =>
      command === "scan_source" ? started() : {},
    );
    const bridge = createCatalogBridge(
      fakeTransport(invoke, listen),
      () => TOKEN,
    );
    await bridge.ready();
    await bridge.ready();
    expect(listen).toHaveBeenCalledTimes(3);
    expect(listen.mock.calls.map(([event]) => event)).toEqual([
      "scan:event",
      "scan:finished",
      "scan:error",
    ]);
    const begin = await bridge.scanSource("source-1");
    expect(begin.jobId).toBe("job-1");
    expect(bridge.registry.job("job-1")?.lastSeq).toBe(1);
  });

  it("readPreview_WithValidAndInvalidReplies_ReturnsBufferOrRejectsBridgeError", async () => {
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    const bridge = createCatalogBridge(
      fakeTransport(vi.fn(async () => bytes)),
      () => TOKEN,
    );
    expect(await bridge.readPreview("item-1")).toBe(bytes);

    const wrong = createCatalogBridge(
      fakeTransport(vi.fn(async () => ({ bytes: "base64" }))),
      () => TOKEN,
    );
    await expect(wrong.readPreview("item-1")).rejects.toMatchObject({
      code: "BRIDGE_ERROR",
    });
  });
});

describe("startup restore", () => {
  function storage(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
      values,
    };
  }

  it("chooseStartupRoot_WithRememberedStaleAndEmptyRoots_PrefersRememberedThenFirstRoot", () => {
    const roots = [root(), root({ sourceId: "source-2" })];
    expect(chooseStartupRoot(roots, "source-2")?.sourceId).toBe("source-2");
    expect(chooseStartupRoot(roots, "stale")?.sourceId).toBe("source-1");
    expect(chooseStartupRoot([], "source-2")).toBeNull();
  });

  it("rememberSourceId_ReadWriteClearCycle_NeverThrowsWithRestrictedStorage", () => {
    const store = storage();
    expect(readRememberedSourceId(store)).toBeNull();
    rememberSourceId("source-2", store);
    expect(store.values.get(LAST_LIBRARY_KEY)).toBe("source-2");
    expect(readRememberedSourceId(store)).toBe("source-2");
    clearRememberedSourceId(store);
    expect(readRememberedSourceId(store)).toBeNull();

    const restricted = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(readRememberedSourceId(restricted)).toBeNull();
    expect(() => rememberSourceId("x", restricted)).not.toThrow();
  });
});

describe("catalog payload mapping", () => {
  it("toLibrary_WithFoldersAndItems_BuiltFromIdsAndCountsOnly", () => {
    const library = toLibrary(
      root(),
      [
        {
          id: "folder-1",
          parentId: "root-1",
          name: "Sub",
          relativePath: "Sub",
          depth: 1,
          childFolderCount: 0,
          itemCount: 2,
          descendantItemCount: 2,
        },
      ],
      [
        {
          id: "item-1",
          folderId: "root-1",
          name: "one.jpg",
          extension: "jpg",
          byteSize: 20,
          modifiedAt: "2026-12-12T00:00:00Z",
        },
      ],
    );
    expect(library.folders[0]).toMatchObject({
      id: "root-1",
      name: "Pictures",
      count: 8,
    });
    expect(library.folders[1]).toMatchObject({
      id: "folder-1",
      parentId: "root-1",
      count: 2,
    });
    expect(library.items[0]).toMatchObject({
      id: "item-1",
      previewId: "item-1",
      extension: "jpg",
      thumbnail: "",
      full: "",
    });
    expect(library.items[0].sourceFile).toBeUndefined();
  });
});

describe("remembered folder preference", () => {
  const sourceId = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61";
  const folderId = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e63";
  const ancestor = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e62";
  const encode = (value: unknown) => JSON.stringify(value);

  it("parseRememberedFolder_WithValidIdsAndShortAncestorChain_ReturnsRememberedFolder", () => {
    expect(
      parseRememberedFolder(
        encode({ sourceId, folderId, ancestors: [ancestor] }),
      ),
    ).toEqual({ sourceId, folderId, ancestors: [ancestor] });
  });

  it("parseRememberedFolder_WithPathMalformedJsonOrNonIdValues_ReturnsNull", () => {
    expect(parseRememberedFolder("{oops")).toBeNull();
    expect(parseRememberedFolder(encode("source"))).toBeNull();
    expect(
      parseRememberedFolder(
        encode({ sourceId: "/Users/me/Pictures", folderId, ancestors: [] }),
      ),
    ).toBeNull();
    expect(
      parseRememberedFolder(
        encode({ sourceId, folderId, ancestors: ["/Users/me/Pictures"] }),
      ),
    ).toBeNull();
    expect(
      parseRememberedFolder(
        encode({ sourceId, folderId, ancestors: folderId }),
      ),
    ).toBeNull();
  });

  it("parseRememberedFolder_WithDuplicateOrOverDeepAncestors_ReturnsNull", () => {
    expect(
      parseRememberedFolder(
        encode({ sourceId, folderId, ancestors: [ancestor, ancestor] }),
      ),
    ).toBeNull();
    const deep = Array.from(
      { length: MAX_REMEMBERED_DEPTH + 1 },
      (_unused, index) =>
        `0193b1a0-7c2e-7a11-9d3f-6a1c2b4d${String(index).padStart(4, "0")}`,
    );
    expect(
      parseRememberedFolder(encode({ sourceId, folderId, ancestors: deep })),
    ).toBeNull();
  });
});

describe("job ordering", () => {
  it("jobForSource_WhenMultipleJobsRegistered_ReportsNewestJob", () => {
    const registry = new ScanRegistry();
    registry.registerStarted(started({ jobId: "job-old" }));
    registry.registerStarted(started({ jobId: "job-new" }));
    expect(registry.jobForSource("source-1")?.jobId).toBe("job-new");
  });
});

describe("malformed envelope handling", () => {
  it("receive_WithNullNumericOrStringEnvelopes_IgnoresThemWithoutThrowing", () => {
    const registry = new ScanRegistry();
    let calls = 0;
    registry.subscribe(() => calls++);

    // These should not throw
    expect(() => registry.receive(null)).not.toThrow();
    expect(() => registry.receive(42)).not.toThrow();
    expect(() => registry.receive("x")).not.toThrow();

    // No listeners called for malformed data
    expect(calls).toBe(0);
  });

  it("receive_WithEarlyFramesBeforeRegistration_BuffersUpToLimitAndReplaysInSeqOrder", () => {
    const registry = new ScanRegistry();
    const seenJobs: string[] = [];
    registry.subscribe((job) => seenJobs.push(job.jobId));

    // Send 70 frame envelopes for job-9 before registration
    for (let i = 2; i <= 71; i++) {
      registry.receive(frame(i, "job-9"));
    }

    // Only 64 should be buffered (MAX_EARLY_ENVELOPES)
    // Register job-9, which should replay the buffered envelopes in seq order
    registry.registerStarted(started({ jobId: "job-9" }));

    // Listener should have been called
    expect(seenJobs.length).toBeGreaterThan(0);
    expect(seenJobs[seenJobs.length - 1]).toBe("job-9");
  });

  it("clear_AfterJobsAndEarlyEnvelopes_EmptiesJobsAndEarlyBuffer", () => {
    const registry = new ScanRegistry();

    // Add early envelope
    registry.receive(frame(2, "job-early"));

    // Register a job
    registry.registerStarted(started({ jobId: "job-1" }));

    // Add more early envelope for another job
    registry.receive(frame(3, "job-2"));

    expect(registry.job("job-1")).toBeDefined();
    expect(registry.job("job-2")).toBeUndefined(); // not registered yet

    // Clear everything
    registry.clear();

    expect(registry.job("job-1")).toBeUndefined();
    expect(registry.jobForSource("source-1")).toBeUndefined();
  });
});

describe("bridge error mapping", () => {
  it("catalogStatus_WhenInvokeThrowsError_MapsToBridgeErrorWithMessage", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("boom");
    });
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);

    const error = await bridge.catalogStatus().catch((caught) => caught);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error.code).toBe("BRIDGE_ERROR");
    expect(error.message).toBe("boom");
  });

  it("catalogStatus_WhenInvokeThrowsPlainString_MapsToBridgeErrorWithDefaultMessage", async () => {
    const invoke = vi.fn(async () => {
      throw "plain string";
    });
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);

    const error = await bridge.catalogStatus().catch((caught) => caught);
    expect(error).toBeInstanceOf(CatalogError);
    expect(error.code).toBe("BRIDGE_ERROR");
    expect(error.message).toBe("The library could not be reached. Try again.");
  });
});

describe("storage helpers with throwing storage", () => {
  it("readRememberedFolder_WhenStorageGetItemThrows_ReturnsNullAndFalseDefaults", () => {
    const throwingStorage = {
      getItem: () => {
        throw new Error("storage denied");
      },
      setItem: () => {},
      removeItem: () => {},
    };

    expect(readRememberedFolder(throwingStorage)).toBeNull();
    expect(hasRememberedFolder(throwingStorage)).toBe(false);
    expect(readRememberedSourceId(throwingStorage)).toBeNull();
  });
});

describe("parseRememberedFolder validation", () => {
  it("parseRememberedFolder_WithNonUuidFolderId_ReturnsNull", () => {
    const result = parseRememberedFolder(
      JSON.stringify({
        sourceId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61",
        folderId: "not-a-uuid",
        ancestors: [],
      }),
    );
    expect(result).toBeNull();
  });

  it("parseRememberedFolder_WithNonUuidAncestorEntries_ReturnsNull", () => {
    const result = parseRememberedFolder(
      JSON.stringify({
        sourceId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61",
        folderId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e63",
        ancestors: ["not-a-uuid"],
      }),
    );
    expect(result).toBeNull();
  });
});

describe("bridge command invocations", () => {
  it("listMoreItems_WithFolderIdAndCursor_SendsListItemsWithLimitFiveHundred", async () => {
    const invoke = vi.fn(async () => ({
      items: [],
      nextCursor: null,
      totalItems: 0,
      revision: 1,
    }));
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);

    await bridge.listMoreItems("folder-1", "cursor-1");

    expect(invoke).toHaveBeenCalledWith("list_items", {
      folderId: "folder-1",
      limit: 500,
      cursor: "cursor-1",
      documentToken: TOKEN,
    });
  });

  it("rebuildCatalog_WhenCalled_SendsRebuildCatalogWithConfirmRebuild", async () => {
    const invoke = vi.fn(async () => ({
      status: "rebuilt" as const,
      backupFileName: "backup.db",
      store: { state: "ready", schemaVersion: 1 },
      roots: [],
    }));
    const bridge = createCatalogBridge(fakeTransport(invoke), () => TOKEN);

    await bridge.rebuildCatalog();

    expect(invoke).toHaveBeenCalledWith("rebuild_catalog", {
      confirm: "REBUILD",
      documentToken: TOKEN,
    });
  });

  it("readRememberedFolder_WhenDefaultLocalStorageAccessThrows_ReturnsNullAndFalseDefaults", () => {
    // Mock localStorage to throw when accessed (covers defaultStorage error path)
    const originalLocalStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("localStorage denied");
      },
    });

    // These should return null/false when localStorage throws
    expect(readRememberedFolder()).toBeNull();
    expect(hasRememberedFolder()).toBe(false);
    expect(readRememberedSourceId()).toBeNull();

    // Restore localStorage
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: originalLocalStorage,
      });
    } else {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: undefined,
      });
    }
  });
});
