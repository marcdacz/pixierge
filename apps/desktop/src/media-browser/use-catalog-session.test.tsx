import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LAST_FOLDER_KEY,
  LAST_LIBRARY_KEY,
  createCatalogBridge,
  parseRememberedFolder,
  type AddLibraryPayload,
  type CatalogStatusPayload,
  type ErrorEnvelope,
  type FolderSummary,
  type ItemSummary,
  type LocateCatalogItemPayload,
  type RootSummary,
  type ScanEvent,
  type SearchItemsPayload,
  type Transport,
} from "./catalog-bridge";
import { restoreFolderPages, useCatalogSession } from "./use-catalog-session";

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";

const root = (
  id: string,
  overrides: Partial<RootSummary> = {},
): RootSummary => ({
  sourceId: `source-${id}`,
  displayName: `Library ${id}`,
  rootFolderId: `root-${id}`,
  availability: "available",
  scanState: "completed",
  revision: 1,
  folderCount: 0,
  itemCount: 2,
  lastScan: null,
  ...overrides,
});

const item = (id: string, folderId: string): ItemSummary => ({
  id,
  folderId,
  name: `${id}.jpg`,
  extension: "jpg",
  byteSize: 20,
  modifiedAt: "2026-12-12T00:00:00Z",
});

const folder = (id: string, parentId: string): FolderSummary => ({
  id,
  parentId,
  name: id,
  relativePath: id,
  depth: 1,
  childFolderCount: 0,
  itemCount: 1,
  descendantItemCount: 1,
});

const started = (sourceId: string, jobId = "job-1"): ScanEvent => ({
  event: "scan.started",
  jobId,
  sourceId,
  runId: "run-1",
  batchSize: 100,
  phase: "discovery",
  batch: 0,
  foldersSeen: 0,
  itemsSeen: 0,
  itemsAdded: 0,
  batchFolders: 0,
  batchItems: 0,
});

type Host = {
  status: CatalogStatusPayload;
  folders: FolderSummary[];
  children?: Record<string, FolderSummary[]>;
  /** Paged children per parent (or source) for cursor regressions. */
  pages?: Record<string, FolderSummary[][]>;
  /** Return the incoming cursor again; the walk must stop, not spin. */
  loopCursor?: Record<string, boolean>;
  /** Gates a scan_source reply so frames can win the race. */
  scanSourceDefer?: Promise<void>;
  /** Gates a cancel_scan reply so terminal frames can win the race. */
  cancelDefer?: Promise<void>;
  /** Answer a cancel as `notRunning` (no terminal frame). */
  cancelResult?: "cancelling" | "notRunning";
  /** One status gate per catalog_status call, consumed in call order. */
  statusDeferQueue?: Promise<void>[];
  /** One optional rejection per catalog_status call, after its gate. */
  statusErrorQueue?: Array<ErrorEnvelope | null>;
  /** One started frame per scan_source call (distinct job ids). */
  startedQueue?: ScanEvent[];
  /** Thrown instead of the root page for the named source (after its gate). */
  rootFoldersError?: Record<string, ErrorEnvelope>;
  /** Gates the root page of one source during a switch. */
  foldersDeferRoot?: Record<string, Promise<void>>;
  /** Gates one folder's item page for out-of-order selection checks. */
  itemsDefer?: Record<string, Promise<void>>;
  /** Thrown instead of an item page for the named folder. */
  itemsError?: Record<string, ErrorEnvelope>;
  /** Thrown after the gate releases: a late rejection for the same folder. */
  itemsReject?: Record<string, ErrorEnvelope>;
  /** Thrown instead of a child page for the named parent folder. */
  foldersError?: Record<string, ErrorEnvelope>;
  /** Resolve to release a parent's pending child page (stale-response tests). */
  foldersDefer?: Record<string, Promise<void>>;
  /** Thrown after the gate releases: a late rejection for the same parent. */
  foldersReject?: Record<string, ErrorEnvelope>;
  items: ItemSummary[];
  add?: AddLibraryPayload;
  addError?: ErrorEnvelope;
  /** Consumed one per add_library call; an envelope entry is thrown. */
  addQueue?: Array<AddLibraryPayload | ErrorEnvelope>;
  started?: ScanEvent;
  /** Thrown instead of the scan_source reply. */
  scanError?: ErrorEnvelope;
  /** Search queue: payloads or errors consumed in call order. */
  searchQueue?: Array<SearchItemsPayload | ErrorEnvelope>;
  /** Search deferral gates: one per search_items call before payload. */
  searchDeferQueue?: Promise<void>[];
  /** Locate queue: payloads or errors consumed in call order. */
  locateQueue?: Array<LocateCatalogItemPayload | ErrorEnvelope>;
  /** Locate deferral gates: one per locate_catalog_item call before payload. */
  locateDeferQueue?: Promise<void>[];
  /** Thrown instead of the rebuild_catalog reply. */
  rebuildError?: ErrorEnvelope;
};

function harness(initial: Host) {
  let data = initial;
  const handlers = new Map<string, (payload: unknown) => void>();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const transport: Transport = {
    invoke: vi.fn(async (command: string, args?: Record<string, unknown>) => {
      calls.push({ command, args });
      switch (command) {
        case "catalog_status": {
          const gate = data.statusDeferQueue?.shift();
          if (gate) await gate;
          const failure = data.statusErrorQueue?.shift();
          if (failure) throw failure;
          return data.status;
        }
        case "list_folders": {
          const parentId = (args?.parentId as string | null) ?? null;
          if (parentId && data.foldersError?.[parentId]) {
            throw data.foldersError[parentId];
          }
          if (!parentId) {
            const rootGate = data.foldersDeferRoot?.[String(args?.sourceId)];
            if (rootGate) await rootGate;
            const rootError = data.rootFoldersError?.[String(args?.sourceId)];
            if (rootError) throw rootError;
          }
          const key = parentId ?? String(args?.sourceId);
          const cursor = (args?.cursor as string | null) ?? null;
          const paged = data.pages?.[key];
          if (paged) {
            const index = cursor ? Number(cursor.split(":").pop()) + 1 : 0;
            const loop = data.loopCursor?.[key];
            const nextCursor = loop
              ? (cursor ?? `${key}:0`)
              : index + 1 < paged.length
                ? `${key}:${index}`
                : null;
            return {
              folders: paged[index] ?? [],
              nextCursor,
              revision: 1,
            };
          }
          if (parentId) {
            const gate = data.foldersDefer?.[parentId];
            if (gate) await gate;
            const late = data.foldersReject?.[parentId];
            if (late) throw late;
          }
          return {
            folders:
              (parentId ? data.children?.[parentId] : data.folders) ??
              data.folders,
            nextCursor: null,
            revision: 1,
          };
        }
        case "list_items":
          if (args?.folderId && data.itemsError?.[String(args.folderId)]) {
            throw data.itemsError[String(args.folderId)];
          }
          if (args?.folderId && data.itemsDefer?.[String(args.folderId)]) {
            await data.itemsDefer[String(args.folderId)];
          }
          if (args?.folderId && data.itemsReject?.[String(args.folderId)]) {
            throw data.itemsReject[String(args.folderId)];
          }
          return {
            items: data.items.filter(
              (entry) => !args?.folderId || entry.folderId === args.folderId,
            ),
            nextCursor: null,
            totalItems: data.items.length,
            revision: 1,
          };
        case "add_library": {
          const next =
            data.addQueue && data.addQueue.length > 0
              ? data.addQueue.shift()
              : data.addError
                ? data.addError
                : data.add;
          if (next && "code" in next) throw next;
          return next;
        }
        case "scan_source":
          if (data.scanSourceDefer) await data.scanSourceDefer;
          if (data.scanError) throw data.scanError;
          return (
            data.startedQueue?.shift() ??
            data.started ??
            started(String(args?.sourceId))
          );
        case "cancel_scan":
          if (data.cancelDefer) await data.cancelDefer;
          if (data.cancelResult === "notRunning") {
            return { status: "notRunning", jobId: args?.jobId };
          }
          return { status: "cancelling", jobId: args?.jobId };
        case "rebuild_catalog":
          if (data.rebuildError) throw data.rebuildError;
          return {
            status: "rebuilt",
            backupFileName: "catalog.corrupt-x.sqlite3",
            store: { state: "ready", schemaVersion: 1 },
            roots: [],
          };
        case "search_items": {
          // Consume this call's own response first so the gate holds THAT
          // payload; a queued payload belongs to exactly one invocation.
          const response = data.searchQueue?.shift();
          const gate = data.searchDeferQueue?.shift();
          if (gate) await gate;
          if (response && "code" in response) throw response;
          return response;
        }
        case "locate_catalog_item": {
          const response = data.locateQueue?.shift();
          const gate = data.locateDeferQueue?.shift();
          if (gate) await gate;
          if (response && "code" in response) throw response;
          return response;
        }
        default:
          throw {
            code: "INVALID_REQUEST",
            message: "unexpected command",
            retryable: false,
          };
      }
    }),
    listen: async (event, handler) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  };
  return {
    bridge: createCatalogBridge(transport, () => TOKEN),
    calls,
    update(patch: Partial<Host>) {
      data = { ...data, ...patch };
    },
    emit(event: string, payload: unknown) {
      handlers.get(event)?.(payload);
    },
  };
}

function envelope(
  seq: number,
  sourceId: string,
  body: Record<string, unknown>,
  jobId = "job-1",
) {
  return { jobId, sourceId, runId: "run-1", seq, ...body };
}

beforeEach(() => localStorage.clear());

describe("startup restore", () => {
  it("useCatalogSession_RememberedLibrary_ReopensWithBoundedPage", async () => {
    localStorage.setItem(LAST_LIBRARY_KEY, "source-b");
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [folder("Sub", "root-b")],
      items: [item("item-1", "root-b")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.selected).toBe("root-b");
    expect(
      result.current.library.items.map((entry) => entry.previewId),
    ).toEqual(["item-1"]);
    const listItems = host.calls.find((call) => call.command === "list_items");
    expect(listItems?.args).toMatchObject({
      documentToken: TOKEN,
      folderId: "root-b",
      limit: 500,
    });
  });

  it("useCatalogSession_StalePreference_ClearsAndOpensFirstRoot", async () => {
    localStorage.setItem(LAST_LIBRARY_KEY, "source-gone");
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("item-1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.root?.sourceId).toBe("source-a");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-a");
  });

  it("useCatalogSession_EmptyCatalog_ShowsAddState", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("empty"));
    expect(result.current.library.items).toHaveLength(0);
  });
});

describe("Add and replacement", () => {
  it("useCatalogSession_RegisterFolder_StartsOneExplicitScan", async () => {
    const source = {
      id: "source-c",
      displayName: "Library c",
      rootFolderId: "root-c",
      availability: "available",
      scanState: "idle",
      revision: 1,
    };
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
      add: {
        status: "registered",
        created: true,
        rootIdentity: "same",
        source,
      },
      started: started("source-c"),
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("empty"));
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("c", { scanState: "running" })],
      },
      items: [item("item-c", "root-c")],
    });
    await act(() => result.current.addFolder());
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-c"));
    expect(
      host.calls.filter((call) => call.command === "scan_source"),
    ).toHaveLength(1);
    expect(
      host.calls.find((call) => call.command === "add_library")?.args,
    ).toEqual({ documentToken: TOKEN });
  });

  it("useCatalogSession_ReplacementCandidate_CachesAndConfirmsWithoutScan", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("item-1", "root-a")],
      addError: {
        code: "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
        message: "A different folder is at this location.",
        retryable: false,
        replacementToken: "token-1",
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.addFolder());
    expect(result.current.replacement?.token).toBe("token-1");

    host.update({
      addError: undefined,
      add: {
        status: "registered",
        created: false,
        rootIdentity: "replaced",
        source: {
          id: "source-a",
          displayName: "Library a",
          rootFolderId: "root-a",
          availability: "available",
          scanState: "interrupted",
          revision: 2,
        },
      },
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { scanState: "interrupted", revision: 2 })],
      },
    });
    await act(() => result.current.confirmReplacement());
    expect(result.current.replacement).toBeNull();
    expect(
      host.calls.find(
        (call) => call.command === "add_library" && call.args?.replacementToken,
      )?.args,
    ).toEqual({ documentToken: TOKEN, replacementToken: "token-1" });
    expect(
      host.calls.filter((call) => call.command === "scan_source"),
    ).toHaveLength(0);
    expect(result.current.scan?.state).toBe("interrupted");
  });
});

describe("correlated scan and cancel", () => {
  it("useCatalogSession_LibraryFrames_AppliesVisibleCancelsOnceAndRetries", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { scanState: "interrupted" })],
      },
      folders: [],
      items: [item("item-1", "root-a")],
      started: started("source-a"),
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.scan?.state).toBe("interrupted"));

    await act(() => result.current.retryImport());
    expect(result.current.scan?.state).toBe("running");
    expect(result.current.scan?.jobId).toBe("job-1");

    // A frame for another library is ignored entirely.
    act(() =>
      host.emit(
        "scan:event",
        envelope(
          2,
          "source-other",
          {
            frame: { ...started("source-other"), event: "scan.progress" },
          },
          "job-other",
        ),
      ),
    );
    expect(result.current.scan?.state).toBe("running");

    act(() =>
      host.emit(
        "scan:event",
        envelope(2, "source-a", {
          frame: {
            ...started("source-a"),
            event: "scan.progress",
            batch: 1,
            itemsAdded: 4,
            itemsSeen: 5,
          },
        }),
      ),
    );
    const registryJob = host.bridge.registry.job("job-1");
    expect({
      lastSeq: registryJob?.lastSeq,
      latest: registryJob?.latest?.itemsAdded,
      terminal: registryJob?.terminal,
    }).toEqual({ lastSeq: 2, latest: 4, terminal: false });
    await waitFor(() => expect(result.current.scan?.itemsAdded).toBe(4));

    await act(() => result.current.cancelImport());
    expect(
      host.calls.find((call) => call.command === "cancel_scan")?.args,
    ).toEqual({ documentToken: TOKEN, jobId: "job-1" });
    expect(result.current.scan?.state).toBe("cancelling");

    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { scanState: "cancelled" })],
      },
    });
    act(() =>
      host.emit(
        "scan:finished",
        envelope(3, "source-a", {
          outcome: {
            state: "cancelled",
            jobId: "job-1",
            sourceId: "source-a",
            runId: "run-1",
            reason: "cancelled",
            errorCode: "SCAN_CANCELLED",
            foldersSeen: 1,
            itemsSeen: 5,
            itemsAdded: 4,
            skipped: 1,
            batchesCommitted: 1,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
          },
        }),
      ),
    );
    await waitFor(() => expect(result.current.scan?.state).toBe("cancelled"));
    expect(result.current.error).toBe("");

    await act(() => result.current.retryImport());
    expect(
      host.calls.filter((call) => call.command === "scan_source"),
    ).toHaveLength(2);
  });
});

describe("multi-root switching", () => {
  const twoRoots = () =>
    harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          root("a", { scanState: "interrupted" }),
          root("b", { itemCount: 1 }),
        ],
      },
      folders: [],
      items: [item("item-a", "root-a"), item("item-b", "root-b")],
      started: started("source-a"),
    });

  it("useCatalogSession_RootSwitch_PreservesEachLibraryScanState", async () => {
    const host = twoRoots();
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-a"));
    // Both registered roots are entries in the approved sidebar tree.
    expect(result.current.library.folders.map((entry) => entry.id)).toEqual([
      "root-a",
      "root-b",
    ]);

    await act(() => result.current.retryImport());
    expect(result.current.scan?.state).toBe("running");

    await act(() => result.current.switchRoot("source-b"));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-b"));
    expect(result.current.selected).toBe("root-b");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-b",
    ]);
    // The interrupted import belongs to A and does not follow the switch.
    expect(result.current.scan).toBeNull();

    // A progress frame and terminal for the hidden library must not alter the
    // visible grid or counts.
    act(() =>
      host.emit(
        "scan:event",
        envelope(2, "source-a", {
          frame: {
            ...started("source-a"),
            event: "scan.progress",
            itemsAdded: 9,
          },
        }),
      ),
    );
    act(() =>
      host.emit(
        "scan:finished",
        envelope(3, "source-a", {
          outcome: {
            state: "completed",
            jobId: "job-1",
            sourceId: "source-a",
            runId: "run-1",
            foldersSeen: 1,
            itemsSeen: 9,
            itemsAdded: 9,
            skipped: 0,
            batchesCommitted: 1,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
          },
        }),
      ),
    );
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status").length,
      ).toBeGreaterThan(2),
    );
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.scan).toBeNull();
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-b",
    ]);

    // Returning to A shows its persisted terminal state and rows.
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          root("a", { scanState: "completed", itemCount: 9 }),
          root("b", { itemCount: 1 }),
        ],
      },
      items: [item("item-a", "root-a"), item("item-b", "root-b")],
    });
    await act(() => result.current.switchRoot("source-a"));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-a"));
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-a",
    ]);
  });

  it("useCatalogSession_FolderIdSelection_SwitchesRootLikeSidebar", async () => {
    const host = twoRoots();
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-a"));
    await act(() => result.current.selectFolder("root-b"));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-b"));
    expect(result.current.selected).toBe("root-b");
  });
});

describe("picker outcomes", () => {
  it("useCatalogSession_CancelledPicker_TreatsAsNoOpNotice", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [{ status: "cancelled" }],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.addFolder());
    expect(result.current.notice).toBe("No folder added.");
    expect(result.current.error).toBe("");
    expect(result.current.phase).toBe("ready");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-a",
    ]);
  });

  it("useCatalogSession_OverlappingLibrary_NamesAndOpensWithoutWriting", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b", { displayName: "Books" })],
      },
      folders: [],
      items: [item("item-a", "root-a"), item("item-b", "root-b")],
      addQueue: [
        {
          code: "SOURCE_OVERLAPS",
          message: 'This folder overlaps "Books". Choose a different folder.',
          retryable: false,
          conflict: {
            sourceId: "source-b",
            displayName: "Books",
            relation: "contains",
          },
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-a"));
    await act(() => result.current.addFolder());
    expect(result.current.overlap).toEqual({
      sourceId: "source-b",
      displayName: "Books",
      relation: "contains",
    });
    await act(() => result.current.openOverlap());
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-b"));
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-b",
    ]);
    expect(
      host.calls.filter((call) => call.command === "add_library"),
    ).toHaveLength(1);
  });

  it("useCatalogSession_AccessFailure_ShowsRetryWithoutChangingLibrary", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [
        {
          code: "ACCESS_DENIED",
          message:
            "This folder cannot be accessed. Check permissions and try again.",
          retryable: true,
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.addFolder());
    expect(result.current.error).toBe(
      "This folder cannot be accessed. Check permissions and try again.",
    );
    expect(result.current.phase).toBe("ready");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-a",
    ]);
  });
});

describe("unsupported-only diagnostics", () => {
  it("useCatalogSession_UnsupportedImages_KeepsApprovedCountForEmptyState", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { scanState: "interrupted", itemCount: 0 })],
      },
      folders: [],
      items: [],
      started: started("source-a"),
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("empty"));
    await act(() => result.current.retryImport());
    act(() =>
      host.emit(
        "scan:finished",
        envelope(3, "source-a", {
          outcome: {
            state: "completed",
            jobId: "job-1",
            sourceId: "source-a",
            runId: "run-1",
            foldersSeen: 1,
            itemsSeen: 3,
            itemsAdded: 0,
            skipped: 3,
            batchesCommitted: 0,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
            diagnostics: { unsupportedFiles: 3 },
          },
        }),
      ),
    );
    await waitFor(() => expect(result.current.scan?.state).toBe("completed"));
    expect(result.current.scan?.itemsAdded).toBe(0);
    expect(result.current.scan?.unsupportedFiles).toBe(3);
  });
});

describe("first import into an empty library", () => {
  it("useCatalogSession_TerminalCommit_PersistedLeavesEmptyPhase", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
      addQueue: [
        {
          status: "registered",
          created: true,
          rootIdentity: "same",
          source: {
            id: "source-g",
            displayName: "Grow",
            rootFolderId: "root-g",
            availability: "available",
            scanState: "idle",
            revision: 1,
          },
        },
      ],
      started: started("source-g"),
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("empty"));
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("g", { scanState: "idle", itemCount: 0 })],
      },
    });
    await act(() => result.current.addFolder());
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-g"));
    expect(result.current.phase).toBe("empty");

    // The import committed rows: the catalog now reports one direct item and
    // many descendants, and the terminal message lands.
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          root("g", {
            scanState: "completed",
            itemCount: 1025,
            revision: 2,
          }),
        ],
      },
      folders: [
        {
          id: "folder-events",
          parentId: "root-g",
          name: "Events",
          relativePath: "Events",
          depth: 1,
          childFolderCount: 0,
          itemCount: 4,
          descendantItemCount: 975,
        },
      ],
      items: [item("item-g1", "root-g")],
    });
    act(() =>
      host.emit(
        "scan:finished",
        envelope(3, "source-g", {
          outcome: {
            state: "completed",
            jobId: "job-1",
            sourceId: "source-g",
            runId: "run-1",
            foldersSeen: 1,
            itemsSeen: 1025,
            itemsAdded: 1025,
            skipped: 0,
            batchesCommitted: 11,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
            diagnostics: {},
          },
        }),
      ),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.scan?.itemsAdded).toBe(1025);
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "item-g1",
    ]);
    expect(
      result.current.library.folders.find(
        (entry) => entry.id === "folder-events",
      )?.count,
    ).toBe(975);
  });
});

describe("nested folder pages", () => {
  it("useCatalogSession_ExpandFolder_LoadsChildrenAndDropsPriorRootPage", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [folder("branch", "root-a")],
      children: { branch: [folder("nested", "branch")] },
      foldersDefer: { branch: gate },
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const ids = () => result.current.library.folders.map((entry) => entry.id);
    expect(ids()).toContain("branch");
    // Children are not read until the tree expands the folder.
    expect(ids()).not.toContain("nested");
    expect(
      host.calls.filter((entry) => entry.args?.parentId === "branch"),
    ).toHaveLength(0);

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.expandFolder("branch");
    });
    // Switch roots before the child page answers: its rows must not appear.
    await act(() => result.current.switchRoot("source-b"));
    release();
    await act(() => pending);
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(ids()).not.toContain("nested");

    // Expanding against the visible root fills the page.
    await act(() => result.current.expandFolder("branch"));
    expect(ids()).toContain("nested");
  });
});

describe("remembered subfolder", () => {
  const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61";
  const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e64";
  const BRANCH = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e62";
  const NESTED = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e63";
  const SOURCE_B = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e65";
  const ROOT_B = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e66";
  const rootSummary = (
    sourceId: string,
    rootFolderId: string,
  ): RootSummary => ({
    sourceId,
    displayName: "Library",
    rootFolderId,
    availability: "available",
    scanState: "completed",
    revision: 1,
    folderCount: 1,
    itemCount: 2,
    lastScan: null,
  });
  const child = (
    id: string,
    parentId: string,
    overrides: Partial<FolderSummary> = {},
  ): FolderSummary => ({
    id,
    parentId,
    name: id,
    relativePath: id,
    depth: 1,
    childFolderCount: 0,
    itemCount: 1,
    descendantItemCount: 1,
    ...overrides,
  });
  const host = () =>
    harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [rootSummary(SOURCE, ROOT)],
      },
      folders: [child(BRANCH, ROOT, { childFolderCount: 1 })],
      children: { [BRANCH]: [child(NESTED, BRANCH)] },
      items: [item("n1", NESTED)],
    });
  const remember = (sourceId = SOURCE, folderId = NESTED) =>
    localStorage.setItem(
      LAST_FOLDER_KEY,
      JSON.stringify({ sourceId, folderId, ancestors: [BRANCH] }),
    );

  it("useCatalogSession_RememberedFolder_ReopensThroughBoundedChildPages", async () => {
    remember();
    const harnessHost = host();
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(NESTED);
    expect(result.current.library.folders.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([ROOT, BRANCH, NESTED]),
    );
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "n1",
    ]);
    expect(
      harnessHost.calls.some(
        (call) =>
          call.command === "list_folders" && call.args?.parentId === BRANCH,
      ),
    ).toBe(true);
    expect(
      harnessHost.calls.some(
        (call) =>
          call.command === "list_items" && call.args?.folderId === NESTED,
      ),
    ).toBe(true);
  });

  it("useCatalogSession_MissingRememberedFolder_FallsBackToRoot", async () => {
    remember();
    const harnessHost = host();
    harnessHost.update({ children: {} });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
    expect(result.current.error).toBe("");
  });

  it("useCatalogSession_MalformedPreference_DiscardsWithoutGuessing", async () => {
    localStorage.setItem(LAST_FOLDER_KEY, "{not-json");
    const harnessHost = host();
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
  });

  it("useCatalogSession_ForeignPreference_Ignores", async () => {
    remember(SOURCE_B);
    const harnessHost = host();
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
  });

  it("useCatalogSession_CatalogIdsAndAncestors_StoresAndClearsAtRootOrSwitch", async () => {
    const harnessHost = host();
    harnessHost.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [rootSummary(SOURCE, ROOT), rootSummary(SOURCE_B, ROOT_B)],
      },
      items: [item("a1", ROOT), item("n1", NESTED)],
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.expandFolder(BRANCH));
    await act(() => result.current.selectFolder(NESTED));
    expect(
      parseRememberedFolder(localStorage.getItem(LAST_FOLDER_KEY)),
    ).toEqual({ sourceId: SOURCE, folderId: NESTED, ancestors: [BRANCH] });
    // Only ids are stored: no path fragment appears anywhere in the value.
    const raw = localStorage.getItem(LAST_FOLDER_KEY) ?? "";
    expect(raw).not.toContain("/");
    expect(raw).not.toContain("\\");

    await act(() => result.current.selectFolder(ROOT));
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();

    await act(() => result.current.selectFolder(NESTED));
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toContain(NESTED);
    await act(() => result.current.switchRoot(SOURCE_B));
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
    expect(result.current.selected).toBe(ROOT_B);
  });
});

describe("remembered subfolder paging", () => {
  const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e71";
  const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e74";
  const BRANCH = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e72";
  const NESTED = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e73";
  const child = (
    id: string,
    parentId: string,
    overrides: Partial<FolderSummary> = {},
  ): FolderSummary => ({
    id,
    parentId,
    name: id,
    relativePath: id,
    depth: 1,
    childFolderCount: 0,
    itemCount: 1,
    descendantItemCount: 1,
    ...overrides,
  });
  const host = (overrides: Partial<Host> = {}) =>
    harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          {
            sourceId: SOURCE,
            displayName: "Library",
            rootFolderId: ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 1,
            itemCount: 2,
            lastScan: null,
          },
        ],
      },
      folders: [],
      items: [item("n1", NESTED), item("r1", ROOT)],
      ...overrides,
    });
  const remember = () =>
    localStorage.setItem(
      LAST_FOLDER_KEY,
      JSON.stringify({
        sourceId: SOURCE,
        folderId: NESTED,
        ancestors: [BRANCH],
      }),
    );

  it("useCatalogSession_KnownLevels_FollowsCursorOnly", async () => {
    remember();
    const harnessHost = host({
      pages: {
        [SOURCE]: [[child("other", ROOT)], [child(BRANCH, ROOT)]],
        [BRANCH]: [[child("other-2", BRANCH)], [child(NESTED, BRANCH)]],
        [NESTED]: [[]],
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(NESTED);
    expect(result.current.library.folders.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([ROOT, BRANCH, NESTED]),
    );
    const cursors = harnessHost.calls
      .filter((call) => call.command === "list_folders" && call.args?.cursor)
      .map((call) => call.args?.cursor);
    expect(cursors).toEqual([`${SOURCE}:0`, `${BRANCH}:0`]);
    // One first page per level plus exactly one extra page per cursor.
    expect(
      harnessHost.calls.filter((call) => call.command === "list_folders"),
    ).toHaveLength(5);
  });

  it("useCatalogSession_UnlistedId_FallsBack", async () => {
    remember();
    const harnessHost = host({
      pages: {
        [SOURCE]: [[child("other", ROOT)]],
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
    expect(result.current.error).toBe("");
  });

  it("useCatalogSession_RepeatedCursor_StopsWithoutSpinning", async () => {
    localStorage.setItem(
      LAST_FOLDER_KEY,
      JSON.stringify({ sourceId: SOURCE, folderId: BRANCH, ancestors: [] }),
    );
    const harnessHost = host({
      pages: { [SOURCE]: [[child("other", ROOT)]] },
      loopCursor: { [SOURCE]: true },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).not.toBeNull();
    expect(
      harnessHost.calls.filter(
        (call) => call.command === "list_folders" && !call.args?.parentId,
      ),
    ).toHaveLength(2);
  });

  it("useCatalogSession_CancelledRestore_StopsImmediately", async () => {
    const harnessHost = host({
      pages: { [SOURCE]: [[child(BRANCH, ROOT)]] },
    });
    const controller = new AbortController();
    controller.abort();
    const result = await restoreFolderPages(
      harnessHost.bridge,
      SOURCE,
      ROOT,
      { folders: [], nextCursor: `${SOURCE}:0`, revision: 1 },
      { sourceId: SOURCE, folderId: BRANCH, ancestors: [] },
      controller.signal,
    );
    expect(result.folderId).toBe(ROOT);
    expect(result.outcome).toBe("inconclusive");
    expect(
      harnessHost.calls.filter((call) => call.command === "list_folders"),
    ).toHaveLength(0);
  });
});

describe("scan and navigation races", () => {
  const terminal = (
    state: "completed" | "cancelled",
    itemsAdded: number,
    jobId = "job-1",
    sourceId = "source-a",
  ) =>
    envelope(
      2,
      sourceId,
      {
        outcome: {
          state,
          jobId,
          sourceId,
          runId: "run-1",
          foldersSeen: 0,
          itemsSeen: itemsAdded,
          itemsAdded,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 2,
          startedAt: "",
          finishedAt: "",
          diagnostics: {},
        },
      },
      jobId,
    );

  it("useCatalogSession_EarlyTerminal_KeepsBeforeScanSourceReturns", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      scanSourceDefer: gate,
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.retryImport();
    });
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === "scan_source")).toBe(
        true,
      ),
    );
    act(() => host.emit("scan:finished", terminal("completed", 4)));
    release();
    await act(async () => {
      await pending;
    });
    expect(result.current.scan?.state).toBe("completed");
    expect(result.current.scan?.itemsAdded).toBe(4);
  });

  it("useCatalogSession_LateCancelReply_DoesNotReplaceTerminal", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      cancelDefer: gate,
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    expect(result.current.scan?.state).toBe("running");
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.cancelImport();
    });
    await waitFor(() => expect(result.current.cancelPending).toBe(true));
    act(() => host.emit("scan:finished", terminal("cancelled", 1)));
    release();
    await act(async () => {
      await pending;
    });
    expect(result.current.scan?.state).toBe("cancelled");
    expect(result.current.cancelPending).toBe(false);
  });

  it("useCatalogSession_SupersededJobTerminal_IgnoredForSameSource", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      startedQueue: [
        started("source-a", "job-1"),
        started("source-a", "job-2"),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    await act(() => result.current.retryImport());
    expect(result.current.scan?.jobId).toBe("job-2");
    act(() => host.emit("scan:finished", terminal("completed", 9, "job-1")));
    expect(result.current.scan?.jobId).toBe("job-2");
    expect(result.current.scan?.state).toBe("running");
    expect(result.current.scan?.itemsAdded).toBe(0);
  });

  it("useCatalogSession_HiddenTerminal_DoesNotCancelRootSwitch", async () => {
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      foldersDeferRoot: { "source-b": gateB },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.switchRoot("source-b");
    });
    await waitFor(() =>
      expect(
        host.calls.some(
          (call) =>
            call.command === "list_folders" &&
            call.args?.sourceId === "source-b" &&
            !call.args?.parentId,
        ),
      ).toBe(true),
    );
    act(() => host.emit("scan:finished", terminal("completed", 3, "job-a")));
    releaseB();
    await act(async () => {
      await pending;
    });
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.selected).toBe("root-b");
    expect(result.current.phase).toBe("ready");
  });

  it("useCatalogSession_ReversedReads_PublishesOnlyLastFolderClick", async () => {
    let releaseX!: () => void;
    const gateX = new Promise<void>((resolve) => {
      releaseX = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a"), folder("folder-y", "root-a")],
      items: [
        item("a1", "root-a"),
        item("x1", "folder-x"),
        item("y1", "folder-y"),
      ],
      itemsDefer: { "folder-x": gateX },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pendingX!: Promise<boolean>;
    act(() => {
      pendingX = result.current.selectFolder("folder-x");
    });
    await waitFor(() =>
      expect(
        host.calls.some(
          (call) =>
            call.command === "list_items" && call.args?.folderId === "folder-x",
        ),
      ).toBe(true),
    );
    await act(() => result.current.selectFolder("folder-y"));
    expect(result.current.selected).toBe("folder-y");
    releaseX();
    await act(async () => {
      await pendingX;
    });
    expect(result.current.selected).toBe("folder-y");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "y1",
    ]);
  });
});

describe("restore budget boundary", () => {
  const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e81";
  const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e84";
  const TARGET = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e83";
  const filler = (index: number): FolderSummary => ({
    id: `filler-${index}`,
    parentId: ROOT,
    name: `filler-${index}`,
    relativePath: `filler-${index}`,
    depth: 1,
    childFolderCount: 0,
    itemCount: 0,
    descendantItemCount: 0,
  });

  it("useCatalogSession_PageBudgetExhausted_KeepsPreference", async () => {
    localStorage.setItem(
      LAST_FOLDER_KEY,
      JSON.stringify({ sourceId: SOURCE, folderId: TARGET, ancestors: [] }),
    );
    const pages = Array.from({ length: 12 }, (_unused, index) => [
      index === 11
        ? { ...filler(11), id: TARGET, name: "target", itemCount: 1 }
        : filler(index),
    ]);
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          {
            sourceId: SOURCE,
            displayName: "Library",
            rootFolderId: ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 1,
            itemCount: 1,
            lastScan: null,
          },
        ],
      },
      folders: [],
      pages: { [SOURCE]: pages },
      items: [item("a1", ROOT), item("t1", TARGET)],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).not.toBeNull();
    expect(result.current.error).toBe("");
  });
});

describe("operation-local recovery", () => {
  it("useCatalogSession_PersistedRunStates_RestoresCancelledPartialAndFailed", async () => {
    for (const state of ["cancelled", "partial", "failed"] as const) {
      localStorage.clear();
      const host = harness({
        status: {
          status: "ok",
          store: { state: "ready", schemaVersion: 1 },
          capabilities: { fileActions: false, multipleRoots: true },
          roots: [root("a", { scanState: state, itemCount: 3 })],
        },
        folders: [],
        items: [item("a1", "root-a")],
      });
      const { result, unmount } = renderHook(() =>
        useCatalogSession(true, host.bridge),
      );
      await waitFor(() => expect(result.current.phase).toBe("ready"));
      expect(result.current.scan?.state).toBe(state);
      expect(result.current.scan?.itemsAdded).toBe(3);
      unmount();
    }
  });

  it("useCatalogSession_ScanState_KeepsPartialReasonsAndFailedReason", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    act(() =>
      host.emit(
        "scan:finished",
        envelope(2, "source-a", {
          outcome: {
            state: "partial",
            jobId: "job-1",
            sourceId: "source-a",
            runId: "run-1",
            foldersSeen: 1,
            itemsSeen: 3,
            itemsAdded: 2,
            skipped: 1,
            batchesCommitted: 1,
            partialReasons: ["One file was unavailable."],
            revision: 2,
            startedAt: "",
            finishedAt: "",
            diagnostics: {},
          },
        }),
      ),
    );
    expect(result.current.scan?.state).toBe("partial");
    expect(result.current.scan?.partialReasons).toEqual([
      "One file was unavailable.",
    ]);

    await act(() => result.current.retryImport());
    act(() =>
      host.emit(
        "scan:error",
        envelope(2, "source-a", {
          error: {
            code: "SCAN_IO_ERROR",
            message: "The import could not finish.",
            retryable: true,
          },
        }),
      ),
    );
    expect(result.current.scan?.state).toBe("failed");
    expect(result.current.scan?.reason).toBe("The import could not finish.");
    // The scan banner owns this failure; the generic error stays empty.
    expect(result.current.error).toBe("");
  });

  it("useCatalogSession_FailedFolderRead_ScopesToFolderAndRetries", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a")],
      items: [item("a1", "root-a"), item("x1", "folder-x")],
      itemsError: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      message: "This folder could not be read.",
    });
    host.update({ itemsError: {} });
    await act(() => result.current.retryRecovery());
    expect(result.current.recovery).toBeNull();
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
  });
});

describe("folder recovery ownership", () => {
  const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5ea1";
  const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5ea4";
  const BRANCH = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5ea2";
  const LEAF = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5ea3";
  const BRANCH_B = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5ea5";
  const child = (
    id: string,
    parentId: string,
    overrides: Partial<FolderSummary> = {},
  ): FolderSummary => ({
    id,
    parentId,
    name: id.slice(-3),
    relativePath: id.slice(-3),
    depth: 1,
    childFolderCount: 0,
    itemCount: 1,
    descendantItemCount: 1,
    ...overrides,
  });
  const host = (overrides: Partial<Host> = {}) =>
    harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          {
            sourceId: SOURCE,
            displayName: "Library",
            rootFolderId: ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 2,
            itemCount: 2,
            lastScan: null,
          },
        ],
      },
      folders: [
        child(BRANCH, ROOT, { childFolderCount: 1 }),
        child(BRANCH_B, ROOT),
      ],
      children: { [BRANCH]: [child(LEAF, BRANCH)] },
      items: [item("r1", ROOT), item("l1", LEAF)],
      ...overrides,
    });

  it("useCatalogSession_LateChildPageFailure_DoesNotReplaceNewerRecovery", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harnessHost = host({
      foldersDefer: { [BRANCH]: gate },
      foldersReject: {
        [BRANCH]: {
          code: "CATALOG_IO_ERROR",
          message: "The older branch failed.",
          retryable: true,
        },
      },
      itemsError: {
        [BRANCH_B]: {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.expandFolder(BRANCH);
    });
    // The user moves on while that child page is in flight.
    await act(() => result.current.selectFolder(BRANCH_B));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: BRANCH_B,
      message: "This folder could not be read.",
    });
    release();
    await act(async () => {
      await pending;
    });
    // The older read's failure must not take the banner from the newer scope.
    expect(result.current.recovery).toMatchObject({
      folderId: BRANCH_B,
      message: "This folder could not be read.",
    });
  });

  it("useCatalogSession_UnrelatedChildPage_DoesNotClearCurrentRecovery", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harnessHost = host({
      foldersDefer: { [BRANCH]: gate },
      itemsError: {
        [BRANCH_B]: {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.expandFolder(BRANCH);
    });
    await act(() => result.current.selectFolder(BRANCH_B));
    expect(result.current.recovery?.folderId).toBe(BRANCH_B);
    release();
    await act(async () => {
      await pending;
    });
    expect(result.current.recovery?.folderId).toBe(BRANCH_B);
    // The rows the successful read returned are still applied.
    expect(result.current.library.folders.map((entry) => entry.id)).toContain(
      LEAF,
    );
  });

  it("useCatalogSession_FailedFolderLoad_ClearsBanner", async () => {
    const harnessHost = host({
      itemsError: {
        [BRANCH_B]: {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.selectFolder(BRANCH_B));
    expect(result.current.recovery?.folderId).toBe(BRANCH_B);
    harnessHost.update({ itemsError: {} });
    await act(() => result.current.retryRecovery());
    expect(result.current.recovery).toBeNull();
    expect(result.current.selected).toBe(BRANCH_B);
  });

  it("useCatalogSession_OlderChildPageSuccess_KeepsItemReadError", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harnessHost = host({
      foldersDefer: { [BRANCH]: gate },
      children: { [BRANCH]: [child(LEAF, BRANCH)] },
      items: [item("r1", ROOT), item("b1", BRANCH), item("l1", LEAF)],
      itemsError: {
        [BRANCH]: {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.expandFolder(BRANCH);
    });
    // The user selects the same folder while its child page is still pending;
    // the item read fails and owns the banner.
    await act(() => result.current.selectFolder(BRANCH));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: BRANCH,
      read: "items",
      message: "This folder could not be read.",
    });
    release();
    await act(async () => {
      await pending;
    });
    // The older child page answers successfully, but it is not the failed
    // read: the item error stays until that read is retried.
    expect(result.current.recovery).toMatchObject({
      folderId: BRANCH,
      read: "items",
      message: "This folder could not be read.",
    });
    harnessHost.update({ itemsError: {} });
    // "Try again" retries the item read, not the child page.
    await act(() => result.current.retryRecovery());
    expect(result.current.recovery).toBeNull();
    expect(result.current.selected).toBe(BRANCH);
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "b1",
    ]);
  });

  it("useCatalogSession_StaleFolderRead_KeepsScanBanner", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const harnessHost = host({
      foldersDefer: { [BRANCH]: gate },
      foldersReject: {
        [BRANCH]: {
          code: "CATALOG_IO_ERROR",
          message: "The older branch failed.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.expandFolder(BRANCH);
    });
    await act(() => result.current.retryImport());
    act(() =>
      harnessHost.emit(
        "scan:finished",
        envelope(2, SOURCE, {
          outcome: {
            state: "completed",
            jobId: "job-1",
            sourceId: SOURCE,
            runId: "run-1",
            foldersSeen: 0,
            itemsSeen: 2,
            itemsAdded: 2,
            skipped: 0,
            batchesCommitted: 1,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
            diagnostics: {},
          },
        }),
      ),
    );
    release();
    await act(async () => {
      await pending;
    });
    // No banner is raised by the superseded read; the completed import stands.
    expect(result.current.recovery).toBeNull();
    expect(result.current.scan?.state).toBe("completed");
  });
});

describe("focused review follow-ups", () => {
  const statusWith = (
    state: string,
    itemCount: number,
    scanState = "completed",
  ): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [
      root("a", {
        scanState,
        itemCount,
        lastScan: {
          id: "run-1",
          state,
          finishedAt: "2026-12-12T00:00:00Z",
        },
      }),
    ],
  });

  it("useCatalogSession_NotRunningCancel_ReconcilesFromPersistedTerminalRun", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      cancelResult: "notRunning",
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    expect(result.current.scan?.state).toBe("running");

    host.update({ status: statusWith("completed", 5) });
    await act(() => result.current.cancelImport());
    expect(result.current.scan?.state).toBe("completed");
    expect(result.current.scan?.itemsAdded).toBe(5);
    expect(result.current.cancelPending).toBe(false);
  });

  it("useCatalogSession_SupersededTerminalRefresh_DoesNotClearNewerRecovery", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a")],
      items: [item("a1", "root-a"), item("x1", "folder-x")],
      itemsError: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
      statusDeferQueue: [Promise.resolve(), gate],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() =>
      host.emit(
        "scan:finished",
        envelope(
          2,
          "source-a",
          {
            outcome: {
              state: "completed",
              jobId: "job-a",
              sourceId: "source-a",
              runId: "run-1",
              foldersSeen: 0,
              itemsSeen: 2,
              itemsAdded: 2,
              skipped: 0,
              batchesCommitted: 1,
              partialReasons: [],
              revision: 2,
              startedAt: "",
              finishedAt: "",
              diagnostics: {},
            },
          },
          "job-a",
        ),
      ),
    );
    // The terminal refresh is parked on its status read. A folder failure now
    // sets recovery, and a successor job claims the source before it finishes.
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(2),
    );
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).not.toBeNull();
    host.update({ itemsError: {} });
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(2),
    );
    host.bridge.registry.registerStarted(started("source-a", "job-new"));
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.scan?.jobId).toBe("job-new");
    expect(result.current.scan?.state).toBe("running");
    expect(result.current.recovery).not.toBeNull();
  });

  it("useCatalogSession_LateRefresh_DoesNotPublishOverNewerSelection", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a")],
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    // Park the refresh on the item read for the folder that is current now.
    host.update({ itemsDefer: { "root-a": gate } });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() =>
      host.emit(
        "scan:finished",
        envelope(
          2,
          "source-a",
          {
            outcome: {
              state: "completed",
              jobId: "job-a",
              sourceId: "source-a",
              runId: "run-1",
              foldersSeen: 0,
              itemsSeen: 2,
              itemsAdded: 2,
              skipped: 0,
              batchesCommitted: 1,
              partialReasons: [],
              revision: 2,
              startedAt: "",
              finishedAt: "",
              diagnostics: {},
            },
          },
          "job-a",
        ),
      ),
    );
    await waitFor(() =>
      expect(
        host.calls.filter(
          (call) =>
            call.command === "list_items" && call.args?.folderId === "root-a",
        ),
      ).toHaveLength(2),
    );
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.selected).toBe("folder-x");
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    // The stale refresh must not put the root's rows under the newer scope.
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
  });

  it("useCatalogSession_LateRefreshFailure_DoesNotReplaceNewerFolderError", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a")],
      items: [item("a1", "root-a")],
      itemsError: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    // Park the refresh on the root page so the folder error lands first.
    host.update({ foldersDeferRoot: { "source-a": gate } });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() =>
      host.emit(
        "scan:finished",
        envelope(
          2,
          "source-a",
          {
            outcome: {
              state: "completed",
              jobId: "job-a",
              sourceId: "source-a",
              runId: "run-1",
              foldersSeen: 0,
              itemsSeen: 1,
              itemsAdded: 1,
              skipped: 0,
              batchesCommitted: 1,
              partialReasons: [],
              revision: 2,
              startedAt: "",
              finishedAt: "",
              diagnostics: {},
            },
          },
          "job-a",
        ),
      ),
    );
    await waitFor(() =>
      expect(
        host.calls.filter(
          (call) =>
            call.command === "list_folders" &&
            call.args?.parentId === null &&
            call.args?.sourceId === "source-a",
        ),
      ).toHaveLength(2),
    );
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
      message: "This folder could not be read.",
    });
    // The refresh now fails its own read; it is stale, so the newer folder
    // error stays.
    host.update({
      itemsError: {
        "root-a": {
          code: "CATALOG_IO_ERROR",
          message: "The library could not be refreshed.",
          retryable: true,
        },
      },
    });
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
      message: "This folder could not be read.",
    });
  });

  it("useCatalogSession_ReversedRootSwitches_LoadsLastSwitch", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b"), root("c")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      statusDeferQueue: [Promise.resolve(), first, second],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    let firstSwitch!: Promise<void>;
    let secondSwitch!: Promise<void>;
    act(() => {
      firstSwitch = result.current.switchRoot("source-b");
    });
    act(() => {
      secondSwitch = result.current.switchRoot("source-c");
    });
    releaseSecond();
    await act(async () => {
      await secondSwitch;
    });
    releaseFirst();
    await act(async () => {
      await firstSwitch;
    });
    expect(result.current.root?.sourceId).toBe("source-c");
    expect(result.current.selected).toBe("root-c");
  });

  it("useCatalogSession_FailedChildFolderPage_RetriesPageNotPicker", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [folder("folder-child", "folder-x")] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
      foldersError: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "This folder could not be read.",
          retryable: true,
        },
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.expandFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      message: "This folder could not be read.",
    });
    host.update({ foldersError: {} });
    await act(() => result.current.retryRecovery());
    expect(result.current.recovery).toBeNull();
    expect(result.current.library.folders.map((entry) => entry.id)).toContain(
      "folder-child",
    );
  });

  it("useCatalogSession_ScanError_MarksUnfinalisedNotSavedFailure", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    act(() =>
      host.emit(
        "scan:error",
        envelope(2, "source-a", {
          error: {
            code: "SCAN_IO_ERROR",
            message: "Finalisation failed.",
            retryable: true,
          },
        }),
      ),
    );
    expect(result.current.scan?.state).toBe("failed");
    expect(result.current.scan?.unfinalized).toBe(true);
    expect(result.current.scan?.reason).toBe("Finalisation failed.");
  });
});

describe("closure round sequences", () => {
  const baseStatus = (
    lastScan: { id: string; state: string; finishedAt: string | null } | null,
    scanState = "completed",
    itemCount = 5,
  ): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a", { scanState, itemCount, lastScan })],
  });
  const terminal = (itemsAdded: number) =>
    envelope(
      2,
      "source-a",
      {
        outcome: {
          state: "completed",
          jobId: "job-1",
          sourceId: "source-a",
          runId: "run-1",
          foldersSeen: 0,
          itemsSeen: itemsAdded,
          itemsAdded,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 2,
          startedAt: "",
          finishedAt: "",
          diagnostics: {},
        },
      },
      "job-1",
    );

  it("useCatalogSession_TerminalDuringCancelReconciliation_Kept", async () => {
    let releaseRefresh!: () => void;
    let releaseStatus!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const host = harness({
      status: baseStatus(null),
      folders: [],
      items: [item("a1", "root-a")],
      cancelResult: "notRunning",
      statusDeferQueue: [Promise.resolve(), refreshGate, statusGate],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    const pending = result.current.cancelImport();
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(2),
    );
    releaseRefresh();
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(3),
    );
    act(() => host.emit("scan:finished", terminal(7)));
    releaseStatus();
    await act(async () => {
      await pending;
    });
    expect(result.current.scan?.state).toBe("completed");
    expect(result.current.scan?.itemsAdded).toBe(7);
    expect(result.current.cancelPending).toBe(false);
  });

  it("useCatalogSession_DifferentRunId_RejectsPersistedRun", async () => {
    const host = harness({
      status: baseStatus(
        { id: "run-other", state: "completed", finishedAt: null },
        "completed",
        5,
      ),
      folders: [],
      items: [item("a1", "root-a")],
      cancelResult: "notRunning",
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    await act(() => result.current.cancelImport());
    expect(result.current.scan?.state).toBe("cancelling");
    expect(result.current.cancelPending).toBe(true);
  });

  it("useCatalogSession_NonterminalPersistedRun_KeepsCancelPending", async () => {
    const host = harness({
      status: baseStatus(null, "running", 5),
      folders: [],
      items: [item("a1", "root-a")],
      cancelResult: "notRunning",
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    await act(() => result.current.cancelImport());
    expect(result.current.scan?.state).toBe("cancelling");
    expect(result.current.cancelPending).toBe(true);
  });

  it("useCatalogSession_SupersededRefreshRejection_SuppressesRecovery", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const host = harness({
      status: baseStatus(null),
      folders: [],
      items: [item("a1", "root-a")],
      statusDeferQueue: [Promise.resolve(), gate],
      statusErrorQueue: [
        null,
        { code: "CATALOG_IO_ERROR", message: "status failed", retryable: true },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() =>
      host.emit(
        "scan:finished",
        envelope(
          2,
          "source-a",
          {
            outcome: {
              state: "completed",
              jobId: "job-a",
              sourceId: "source-a",
              runId: "run-a",
              foldersSeen: 0,
              itemsSeen: 1,
              itemsAdded: 1,
              skipped: 0,
              batchesCommitted: 1,
              partialReasons: [],
              revision: 2,
              startedAt: "",
              finishedAt: "",
              diagnostics: {},
            },
          },
          "job-a",
        ),
      ),
    );
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(2),
    );
    host.bridge.registry.registerStarted(started("source-a", "job-new"));
    release();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_AfterSwitchClaim_OlderLoadRootCannotPublish", async () => {
    let releaseOld!: () => void;
    let releaseSwitch!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [],
      items: [item("a1", "root-a")],
      statusDeferQueue: [Promise.resolve(), oldGate, switchGate],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    host.update({ foldersDeferRoot: { "source-a": oldGate } });
    const oldLoad = result.current.retryStartup();
    await waitFor(() =>
      expect(
        host.calls.filter((call) => call.command === "catalog_status"),
      ).toHaveLength(2),
    );
    const nextLoad = result.current.switchRoot("source-b");
    releaseSwitch();
    await act(async () => {
      await nextLoad;
    });
    releaseOld();
    await act(async () => {
      await oldLoad;
    });
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-b");
  });

  it("useCatalogSession_FailedLoadMore_RetriesExactPageWithCursor", async () => {
    const BRANCH = "folder-branch";
    const FIRST = "folder-first";
    const SECOND = "folder-second";
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      pages: {
        "source-a": [
          [
            {
              id: BRANCH,
              parentId: "root-a",
              name: "Branch",
              relativePath: "Branch",
              depth: 1,
              childFolderCount: 2,
              itemCount: 1,
              descendantItemCount: 2,
            },
          ],
        ],
        [BRANCH]: [
          [
            {
              id: FIRST,
              parentId: BRANCH,
              name: "First",
              relativePath: "Branch/First",
              depth: 2,
              childFolderCount: 0,
              itemCount: 1,
              descendantItemCount: 1,
            },
          ],
          [
            {
              id: SECOND,
              parentId: BRANCH,
              name: "Second",
              relativePath: "Branch/Second",
              depth: 2,
              childFolderCount: 0,
              itemCount: 1,
              descendantItemCount: 1,
            },
          ],
        ],
      },
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.expandFolder(BRANCH));
    expect(result.current.library.folders.map((entry) => entry.id)).toContain(
      FIRST,
    );
    host.update({
      foldersError: {
        [BRANCH]: {
          code: "CATALOG_IO_ERROR",
          message: "The next page failed.",
          retryable: true,
        },
      },
    });
    await act(() => result.current.loadMoreFolders(BRANCH));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: BRANCH,
      more: true,
    });
    host.update({ foldersError: {} });
    await act(() => result.current.retryRecovery());
    expect(result.current.recovery).toBeNull();
    expect(result.current.library.folders.map((entry) => entry.id)).toContain(
      SECOND,
    );
  });
});

describe("unfinalised flag lifetime", () => {
  it("useCatalogSession_NewJobBeforeFinalizedFailure_Resets", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
      folders: [],
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    act(() =>
      host.emit(
        "scan:error",
        envelope(2, "source-a", {
          error: {
            code: "SCAN_IO_ERROR",
            message: "Finalisation failed.",
            retryable: true,
          },
        }),
      ),
    );
    expect(result.current.scan?.unfinalized).toBe(true);

    await act(() => result.current.retryImport());
    expect(result.current.scan?.unfinalized).toBeUndefined();
    act(() =>
      host.emit(
        "scan:finished",
        envelope(2, "source-a", {
          outcome: {
            state: "failed",
            jobId: "job-1",
            sourceId: "source-a",
            runId: "run-1",
            foldersSeen: 0,
            itemsSeen: 1,
            itemsAdded: 1,
            skipped: 0,
            batchesCommitted: 1,
            partialReasons: [],
            revision: 2,
            startedAt: "",
            finishedAt: "",
            diagnostics: {},
          },
        }),
      ),
    );
    expect(result.current.scan?.state).toBe("failed");
    expect(result.current.scan?.unfinalized).toBe(false);
  });

  const baseStatus = (
    lastScan: { id: string; state: string; finishedAt: string | null } | null,
    scanState = "completed",
    itemCount = 5,
  ): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a", { scanState, itemCount, lastScan })],
  });
  const terminal = (itemsAdded: number) =>
    envelope(
      2,
      "source-a",
      {
        outcome: {
          state: "completed",
          jobId: "job-1",
          sourceId: "source-a",
          runId: "run-1",
          foldersSeen: 0,
          itemsSeen: itemsAdded,
          itemsAdded,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 2,
          startedAt: "",
          finishedAt: "",
          diagnostics: {},
        },
      },
      "job-1",
    );

  it("useCatalogSession_LateTerminalAfterHandler_ClearsPendingCancel", async () => {
    const host = harness({
      status: baseStatus(
        { id: "run-other", state: "completed", finishedAt: null },
        "completed",
        5,
      ),
      folders: [],
      items: [item("a1", "root-a")],
      cancelResult: "notRunning",
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    await act(() => result.current.cancelImport());
    expect(result.current.cancelPending).toBe(true);
    act(() => host.emit("scan:finished", terminal(4)));
    expect(result.current.scan?.state).toBe("completed");
    expect(result.current.cancelPending).toBe(false);
  });

  it("useCatalogSession_PendingCancel_ScopedToJobAndRoot", async () => {
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { scanState: "running" }), root("b")],
      },
      folders: [],
      items: [item("a1", "root-a"), item("b1", "root-b")],
      cancelResult: "notRunning",
      startedQueue: [
        started("source-a", "job-1"),
        started("source-b", "job-2"),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    await act(() => result.current.retryImport());
    await act(() => result.current.cancelImport());
    expect(result.current.cancelPending).toBe(true);
    await act(() => result.current.switchRoot("source-b"));
    await act(() => result.current.retryImport());
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.scan?.jobId).toBe("job-2");
    expect(result.current.cancelPending).toBe(false);
    act(() => host.emit("scan:finished", terminal(4)));
    expect(result.current.scan?.state).toBe("running");
    expect(result.current.cancelPending).toBe(false);
  });

  it("useCatalogSession_GatedSwitch_InFlightOlderLoadCannotPublish", async () => {
    let releaseOld!: () => void;
    let releaseSwitch!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [],
      items: [item("a1", "root-a"), item("b1", "root-b")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    localStorage.removeItem(LAST_LIBRARY_KEY);
    host.update({ foldersDeferRoot: { "source-a": oldGate } });
    const rootListCalls = () =>
      host.calls.filter(
        (call) =>
          call.command === "list_folders" &&
          call.args?.parentId === null &&
          call.args?.sourceId === "source-a",
      ).length;
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const oldBaseline = rootListCalls();
    const oldLoad = result.current.retryStartup();
    await waitFor(() => expect(rootListCalls()).toBeGreaterThan(oldBaseline));

    const statusBaseline = statusCalls();
    host.update({ statusDeferQueue: [switchGate] });
    const nextLoad = result.current.switchRoot("source-b");
    await waitFor(() => expect(statusCalls()).toBe(statusBaseline + 1));
    // B is still awaiting its status: A resolves while B owns navigation.
    releaseOld();
    await act(async () => {
      await oldLoad;
    });
    expect(result.current.root?.sourceId).toBe("source-a");
    expect(result.current.phase).toBe("loading");
    expect(result.current.error).toBe("");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBeNull();

    releaseSwitch();
    await act(async () => {
      await nextLoad;
    });
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.phase).toBe("ready");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-b");

    // Register a different root after the switch. This loads through
    // afterRegistration without a new switch claim, so a stale claim would
    // reject it.
    const sourceC = {
      id: "source-c",
      displayName: "Library c",
      rootFolderId: "root-c",
      availability: "available" as const,
      itemCount: 1,
      scanState: "idle" as const,
      revision: 1,
    };
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b"), root("c")],
      },
      items: [item("a1", "root-a"), item("b1", "root-b"), item("c1", "root-c")],
      addQueue: [
        {
          status: "registered",
          created: true,
          rootIdentity: "same",
          source: sourceC,
        },
      ],
    });
    await act(() => result.current.addFolder());
    expect(result.current.root?.sourceId).toBe("source-c");
    expect(result.current.phase).toBe("ready");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-c");
  });

  it("useCatalogSession_AfterSwitchOwnsNavigation_OlderRejectionCannotPublish", async () => {
    let releaseOld!: () => void;
    let releaseSwitch!: () => void;
    const oldGate = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b")],
      },
      folders: [],
      items: [item("a1", "root-a"), item("b1", "root-b")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    localStorage.removeItem(LAST_LIBRARY_KEY);
    host.update({
      foldersDeferRoot: { "source-a": oldGate },
      rootFoldersError: {
        "source-a": {
          code: "CATALOG_IO_ERROR",
          message: "The older read failed.",
          retryable: true,
        },
      },
    });
    const rootListCalls = () =>
      host.calls.filter(
        (call) =>
          call.command === "list_folders" &&
          call.args?.parentId === null &&
          call.args?.sourceId === "source-a",
      ).length;
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const oldBaseline = rootListCalls();
    const oldLoad = result.current.retryStartup();
    await waitFor(() => expect(rootListCalls()).toBeGreaterThan(oldBaseline));

    const statusBaseline = statusCalls();
    host.update({ statusDeferQueue: [switchGate] });
    const nextLoad = result.current.switchRoot("source-b");
    await waitFor(() => expect(statusCalls()).toBe(statusBaseline + 1));
    // B is still awaiting its status: A rejects while B owns navigation.
    releaseOld();
    await act(async () => {
      await oldLoad;
    });
    expect(result.current.root?.sourceId).toBe("source-a");
    expect(result.current.phase).toBe("loading");
    expect(result.current.error).toBe("");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBeNull();

    releaseSwitch();
    await act(async () => {
      await nextLoad;
    });
    expect(result.current.root?.sourceId).toBe("source-b");
    expect(result.current.phase).toBe("ready");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-b");

    const sourceC = {
      id: "source-c",
      displayName: "Library c",
      rootFolderId: "root-c",
      availability: "available" as const,
      itemCount: 1,
      scanState: "idle" as const,
      revision: 1,
    };
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a"), root("b"), root("c")],
      },
      items: [item("a1", "root-a"), item("b1", "root-b"), item("c1", "root-c")],
      rootFoldersError: {},
      addQueue: [
        {
          status: "registered",
          created: true,
          rootIdentity: "same",
          source: sourceC,
        },
      ],
    });
    await act(() => result.current.addFolder());
    expect(result.current.root?.sourceId).toBe("source-c");
    expect(result.current.phase).toBe("ready");
    expect(localStorage.getItem(LAST_LIBRARY_KEY)).toBe("source-c");
  });
});

describe("selection owning the grid before a terminal refresh", () => {
  const completed = (jobId = "job-a") =>
    envelope(
      2,
      "source-a",
      {
        outcome: {
          state: "completed",
          jobId,
          sourceId: "source-a",
          runId: "run-1",
          foldersSeen: 0,
          itemsSeen: 2,
          itemsAdded: 2,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 2,
          startedAt: "",
          finishedAt: "",
          diagnostics: {},
        },
      },
      jobId,
    );
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a")],
  });

  it("useCatalogSession_PendingRefresh_ReadsSettledFolder", async () => {
    let releaseSelection!: () => void;
    const selectionGate = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    let releaseChildren!: () => void;
    const childrenGate = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The selection parks on its item read and then on its child page; the
    // refresh's status read waits behind the selection it can still see.
    host.update({
      itemsDefer: { "folder-x": selectionGate },
      foldersDefer: { "folder-x": childrenGate },
      statusDeferQueue: [statusGate],
    });
    const selection = result.current.selectFolder("folder-x");
    await waitFor(() => expect(itemReads("folder-x")).toBe(1));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // The completion is queued, not read, while the selection owns the grid.
    expect(statusCalls()).toBe(1);
    releaseSelection();
    await waitFor(() => expect(result.current.selected).toBe("folder-x"));
    // The grid landed before the import's committed rows reached the client.
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
    expect(result.current.totalItems).toBe(2);
    host.update({
      items: [
        item("a1", "root-a"),
        item("x2", "folder-x"),
        item("x3", "folder-x"),
      ],
    });
    // The child page settles; the queued refresh now reads the settled folder.
    releaseChildren();
    await act(async () => {
      await selection;
    });
    await waitFor(() => expect(statusCalls()).toBe(2));
    releaseStatus();
    await waitFor(() =>
      expect(result.current.library.items.map((entry) => entry.id)).toEqual([
        "x2",
        "x3",
      ]),
    );
    expect(result.current.totalItems).toBe(3);
    expect(result.current.selected).toBe("folder-x");
    // The folder the user was leaving is never re-read.
    expect(itemReads("root-a")).toBe(1);
    expect(itemReads("folder-x")).toBe(2);
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_QueuedRefreshRejection_KeepsFailedFolderRetry", async () => {
    let releaseSelection!: () => void;
    const selectionGate = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The selection parks on its item read, then rejects when it is released.
    host.update({
      itemsDefer: { "folder-x": selectionGate },
      itemsReject: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "The folder could not be read.",
          retryable: true,
        },
      },
      statusDeferQueue: [statusGate],
      statusErrorQueue: [
        {
          code: "CATALOG_IO_ERROR",
          message: "The library could not be re-read.",
          retryable: true,
        },
      ],
    });
    const selection = result.current.selectFolder("folder-x");
    await waitFor(() => expect(itemReads("folder-x")).toBe(1));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusCalls()).toBe(1);
    // The read fails: the folder's own recovery offers Retry for that folder.
    releaseSelection();
    await act(async () => {
      await selection;
    });
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    expect(result.current.selected).toBe("root-a");
    // The queued refresh rejects from behind that selection: its background
    // failure must not replace the folder's Retry.
    await waitFor(() => expect(statusCalls()).toBe(2));
    releaseStatus();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "a1",
    ]);
    // Retry still reissues the folder's item read.
    host.update({
      itemsReject: {},
      statusDeferQueue: [],
      statusErrorQueue: [],
    });
    const reads = itemReads("folder-x");
    await act(() => result.current.retryRecovery());
    expect(itemReads("folder-x")).toBe(reads + 1);
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_RapidSelection_RefreshesOnlySettledFolder", async () => {
    let releaseSelection!: () => void;
    const selectionGate = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a"), folder("folder-y", "root-a")],
      children: { "folder-x": [], "folder-y": [] },
      items: [
        item("a1", "root-a"),
        item("x1", "folder-x"),
        item("y1", "folder-y"),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    host.update({ itemsDefer: { "folder-x": selectionGate } });
    const pending = result.current.selectFolder("folder-x");
    await waitFor(() => expect(itemReads("folder-x")).toBe(1));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusCalls()).toBe(1);
    // A second click supersedes the first before it settles.
    await act(() => result.current.selectFolder("folder-y"));
    expect(result.current.selected).toBe("folder-y");
    // The queued completion reads the folder the last click left on screen,
    // once, and never the one that was abandoned.
    await waitFor(() => expect(statusCalls()).toBe(2));
    await waitFor(() => expect(itemReads("folder-y")).toBe(2));
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "y1",
    ]);
    // The abandoned read answers last and publishes nothing.
    releaseSelection();
    await act(async () => {
      await pending;
    });
    expect(result.current.selected).toBe("folder-y");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "y1",
    ]);
    expect(itemReads("folder-x")).toBe(1);
    expect(statusCalls()).toBe(2);
  });

  it("useCatalogSession_RepeatedTerminalEvents_RunsOneRefreshPerSelection", async () => {
    let releaseSelection!: () => void;
    const selectionGate = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    host.update({ itemsDefer: { "folder-x": selectionGate } });
    const selection = result.current.selectFolder("folder-x");
    await waitFor(() => expect(itemReads("folder-x")).toBe(1));
    // Two jobs report a terminal for the same library while the selection owns
    // the grid: the completions coalesce instead of refreshing twice.
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed("job-a")));
    host.bridge.registry.registerStarted(started("source-a", "job-b"));
    act(() => host.emit("scan:finished", completed("job-b")));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusCalls()).toBe(1);
    releaseSelection();
    await act(async () => {
      await selection;
    });
    await waitFor(() => expect(statusCalls()).toBe(2));
    await waitFor(() => expect(itemReads("folder-x")).toBe(2));
    expect(statusCalls()).toBe(2);
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
  });

  it("useCatalogSession_SupersedingSelectionFails_ReadsVisibleFolder", async () => {
    let releaseSelection!: () => void;
    const selectionGate = new Promise<void>((resolve) => {
      releaseSelection = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a"), folder("folder-y", "root-a")],
      children: { "folder-x": [], "folder-y": [] },
      items: [
        item("a1", "root-a"),
        item("x1", "folder-x"),
        item("y1", "folder-y"),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    host.update({
      itemsDefer: { "folder-x": selectionGate },
      itemsError: {
        "folder-y": {
          code: "CATALOG_IO_ERROR",
          message: "The folder could not be read.",
          retryable: true,
        },
      },
    });
    const pending = result.current.selectFolder("folder-x");
    await waitFor(() => expect(itemReads("folder-x")).toBe(1));
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(statusCalls()).toBe(1);
    // A newer click fails: it cancels the pending selection and keeps its own
    // Retry, while the root stays the folder on screen.
    await act(() => result.current.selectFolder("folder-y"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-y",
      read: "items",
    });
    expect(result.current.selected).toBe("root-a");
    // The queued completion reads the folder that is actually on screen.
    await waitFor(() => expect(itemReads("root-a")).toBe(2));
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "a1",
    ]);
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-y",
    });
    releaseSelection();
    await act(async () => {
      await pending;
    });
    expect(result.current.selected).toBe("root-a");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "a1",
    ]);
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-y",
    });
  });

  it("useCatalogSession_OlderChildPageAnswersLast_KeepsNewestFolderRemembered", async () => {
    // Preferences are validated as catalog ids, so this case needs real ones.
    const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e81";
    const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e84";
    const X = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e82";
    const Y = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e83";
    let releaseChildren!: () => void;
    const childrenGate = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });
    const host = harness({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a", { sourceId: SOURCE, rootFolderId: ROOT })],
      },
      folders: [folder(X, ROOT), folder(Y, ROOT)],
      children: { [X]: [], [Y]: [] },
      items: [item("x1", X), item("y1", Y)],
    });
    const { result, unmount } = renderHook(() =>
      useCatalogSession(true, host.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    // Park the first selection on its child page, after its items landed.
    host.update({ foldersDefer: { [X]: childrenGate } });
    const stale = result.current.selectFolder(X);
    await waitFor(() => expect(result.current.selected).toBe(X));
    await act(() => result.current.selectFolder(Y));
    expect(result.current.selected).toBe(Y);
    expect(
      parseRememberedFolder(localStorage.getItem(LAST_FOLDER_KEY)),
    ).toEqual({ sourceId: SOURCE, folderId: Y, ancestors: [] });
    // The older selection's child page answers: it must not claim the
    // preference back.
    releaseChildren();
    await act(async () => {
      await stale;
    });
    expect(result.current.selected).toBe(Y);
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "y1",
    ]);
    expect(
      parseRememberedFolder(localStorage.getItem(LAST_FOLDER_KEY)),
    ).toEqual({ sourceId: SOURCE, folderId: Y, ancestors: [] });
    // What is stored is what a reopen restores.
    unmount();
    const reopened = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(reopened.result.current.phase).toBe("ready"));
    expect(reopened.result.current.selected).toBe(Y);
    expect(
      reopened.result.current.library.items.map((entry) => entry.id),
    ).toEqual(["y1"]);
  });
});

describe("completion retained across a same-source handoff", () => {
  const completed = (jobId = "job-a") =>
    envelope(
      2,
      "source-a",
      {
        outcome: {
          state: "completed",
          jobId,
          sourceId: "source-a",
          runId: "run-1",
          foldersSeen: 0,
          itemsSeen: 2,
          itemsAdded: 2,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 2,
          startedAt: "",
          finishedAt: "",
          diagnostics: {},
        },
      },
      jobId,
    );
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a")],
  });
  const ioError = (message: string): ErrorEnvelope => ({
    code: "CATALOG_IO_ERROR",
    message,
    retryable: true,
  });

  it("useCatalogSession_ParkedRefreshLosesToFailedSelection_RefreshesVisibleFolder", async () => {
    let releaseStatus!: () => void;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The completion refresh starts first and parks on its status read.
    host.update({
      statusDeferQueue: [statusGate],
      itemsError: { "folder-x": ioError("The folder could not be read.") },
    });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // Bootstrap read the library once; this refresh is parked on its second.
    expect(statusCalls()).toBe(2);
    // A selection now fails, leaving the root on screen with its own Retry.
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    expect(result.current.selected).toBe("root-a");
    // The import commits rows for the folder that is still on screen.
    host.update({
      items: [
        item("a1", "root-a"),
        item("a2", "root-a"),
        item("x1", "folder-x"),
      ],
      itemsError: {},
      statusDeferQueue: [],
    });
    releaseStatus();
    // The completion is retained across the handoff: it re-reads the library
    // and refreshes the folder on screen instead of dropping the new rows.
    await waitFor(() => expect(statusCalls()).toBe(3));
    await waitFor(() =>
      expect(result.current.library.items.map((entry) => entry.id)).toEqual([
        "a1",
        "a2",
      ]),
    );
    expect(result.current.totalItems).toBe(3);
    expect(itemReads("root-a")).toBe(2);
    // The failed folder keeps its Retry through the completed refresh.
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    // Retry re-issues the item read for the folder that failed, not the root.
    host.update({ itemsError: {} });
    const reads = itemReads("folder-x");
    await act(() => result.current.retryRecovery());
    expect(itemReads("folder-x")).toBe(reads + 1);
    const retried = [...host.calls]
      .reverse()
      .find((call) => call.command === "list_items");
    expect(retried?.args?.folderId).toBe("folder-x");
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "x1",
    ]);
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_ParkedRefreshLosesToSuccessfulSelection_RereadsSettledFolder", async () => {
    let releaseItems!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseItems = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The refresh has passed its ownership check and parks on the item read.
    host.update({ itemsDefer: { "root-a": rootGate } });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await waitFor(() => expect(itemReads("root-a")).toBe(2));
    // A newer selection succeeds while those rows are still in flight.
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.selected).toBe("folder-x");
    host.update({
      items: [
        item("a1", "root-a"),
        item("x1", "folder-x"),
        item("x2", "folder-x"),
      ],
    });
    releaseItems();
    // The retained completion reads the folder on screen and publishes its
    // post-import rows; the rows read for the folder the user left are never
    // put under the newer scope.
    await waitFor(() => expect(statusCalls()).toBe(3));
    await waitFor(() =>
      expect(result.current.library.items.map((entry) => entry.id)).toEqual([
        "x1",
        "x2",
      ]),
    );
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.totalItems).toBe(3);
    expect(itemReads("root-a")).toBe(2);
    expect(itemReads("folder-x")).toBe(2);
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_RejectedRefresh_RetainedAcrossSuccessfulSelection", async () => {
    let releaseItems!: () => void;
    const rootGate = new Promise<void>((resolve) => {
      releaseItems = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The refresh's own read of the folder being left rejects after the switch.
    host.update({
      itemsDefer: { "root-a": rootGate },
      itemsReject: { "root-a": ioError("The library could not be re-read.") },
    });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await waitFor(() => expect(itemReads("root-a")).toBe(2));
    await act(() => result.current.selectFolder("folder-x"));
    host.update({
      items: [
        item("a1", "root-a"),
        item("x1", "folder-x"),
        item("x2", "folder-x"),
      ],
      itemsReject: {},
    });
    releaseItems();
    // The rejected attempt is not dropped: it is retried against the folder
    // that is active now, so the completion still lands.
    await waitFor(() => expect(statusCalls()).toBe(3));
    await waitFor(() =>
      expect(result.current.library.items.map((entry) => entry.id)).toEqual([
        "x1",
        "x2",
      ]),
    );
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_FolderRetryFailedBeforeTerminal_Kept", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // The folder read fails before the completion is delivered.
    host.update({
      itemsError: { "folder-x": ioError("The folder could not be read.") },
    });
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    host.update({
      items: [
        item("a1", "root-a"),
        item("a2", "root-a"),
        item("x1", "folder-x"),
      ],
      itemsError: {},
    });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    // The refresh publishes the committed rows, and the terminal delivery does
    // not erase the folder's Retry on the way.
    await waitFor(() => expect(itemReads("root-a")).toBe(2));
    await waitFor(() =>
      expect(result.current.library.items.map((entry) => entry.id)).toEqual([
        "a1",
        "a2",
      ]),
    );
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    // Retry still re-issues that folder's read rather than a library refresh.
    const reads = itemReads("folder-x");
    await act(() => result.current.retryRecovery());
    expect(itemReads("folder-x")).toBe(reads + 1);
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_FolderRetry_NotReplacedByLibraryRefreshRetry", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      children: { "folder-x": [] },
      items: [item("a1", "root-a"), item("x1", "folder-x")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    host.update({
      itemsError: { "folder-x": ioError("The folder could not be read.") },
    });
    await act(() => result.current.selectFolder("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
    });
    // The completion's own status read now rejects.
    host.update({
      itemsError: {},
      statusErrorQueue: [ioError("The library could not be re-read.")],
    });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await waitFor(() => expect(statusCalls()).toBe(2));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      read: "items",
    });
    const reads = itemReads("folder-x");
    host.update({ statusErrorQueue: [] });
    await act(() => result.current.retryRecovery());
    expect(itemReads("folder-x")).toBe(reads + 1);
    expect(result.current.selected).toBe("folder-x");
    expect(result.current.recovery).toBeNull();
  });

  it("useCatalogSession_GenuineRefreshFailure_PublishesOneLibraryRetryWithoutSpinning", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("a1", "root-a")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    const statusCalls = () =>
      host.calls.filter((call) => call.command === "catalog_status").length;
    const itemReads = (folderId: string) =>
      host.calls.filter(
        (call) =>
          call.command === "list_items" && call.args?.folderId === folderId,
      ).length;
    // Nothing competes with this refresh: its own read simply fails.
    host.update({
      itemsReject: { "root-a": ioError("The library could not be re-read.") },
    });
    host.bridge.registry.registerStarted(started("source-a", "job-a"));
    act(() => host.emit("scan:finished", completed()));
    await waitFor(() =>
      expect(result.current.recovery).toMatchObject({
        kind: "refresh",
        sourceId: "source-a",
        message: "The library could not be re-read.",
      }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    // One attempt, one banner: a failure that nothing superseded is final.
    expect(statusCalls()).toBe(2);
    expect(itemReads("root-a")).toBe(2);
    // Retry re-runs the library read the completion failed.
    host.update({
      items: [item("a1", "root-a"), item("a2", "root-a")],
      itemsReject: {},
    });
    await act(() => result.current.retryRecovery());
    expect(statusCalls()).toBe(3);
    expect(result.current.library.items.map((entry) => entry.id)).toEqual([
      "a1",
      "a2",
    ]);
    expect(result.current.recovery).toBeNull();
  });
});

describe("search session", () => {
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a")],
  });

  const searchPage = (
    items: ItemSummary[],
    nextCursor: string | null = null,
    totalMatches?: number,
    folderTrails: Record<string, FolderSummary[]> = {},
  ): SearchItemsPayload => ({
    items,
    nextCursor,
    totalMatches,
    folderTrails: Object.fromEntries(
      Object.entries(folderTrails).map(([key, folders]) => [
        key,
        folders.map((folder) => ({ id: folder.id, name: folder.name })),
      ]),
    ),
    revision: 1,
  });

  it("useCatalogSession_FirstPageSearch_IssuesParsedQueryAndFolderScope", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      items: [],
      searchQueue: [
        searchPage(
          [item("s1", "folder-x"), item("s2", "folder-x")],
          "cursor-2",
          42,
          {
            "folder-x": [folder("folder-x", "root-a")],
          },
        ),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch('folder:"Trips/20*" Shared'));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    const searchCalls = host.calls.filter(
      (call) => call.command === "search_items",
    );
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]?.args).toMatchObject({
      documentToken: TOKEN,
      folderId: "root-a",
      filenameText: "Shared",
      folderPattern: "Trips/20*",
      limit: 100,
      cursor: null,
    });

    expect(result.current.searchItems.map((entry) => entry.id)).toEqual([
      "s1",
      "s2",
    ]);
    expect(result.current.searchTrails).toMatchObject({
      "folder-x": [{ id: "folder-x", name: "folder-x" }],
    });
    expect(result.current.searchTotal).toBe(42);
    expect(result.current.searchNextCursor).toBe("cursor-2");
    expect(result.current.appliedSearch).toBe('folder:"Trips/20*" Shared');
    expect(result.current.searchPending).toBe(false);
    expect(result.current.searchBusy).toBe(false);
  });

  it("useCatalogSession_RapidInput_DebouncesAndSearchesFinalValueOnce", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [searchPage([item("s-final", "root-a")], null, 1)],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("first"));
    act(() => result.current.setSearch("second"));
    act(() => result.current.setSearch("final"));

    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    const searchCalls = host.calls.filter(
      (call) => call.command === "search_items",
    );
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]?.args?.filenameText).toBe("final");
    expect(result.current.searchItems.map((entry) => entry.id)).toEqual([
      "s-final",
    ]);
  });

  it("useCatalogSession_NewerQuerySupersedes_DropsLateReply", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchDeferQueue: [firstGate],
      searchQueue: [
        searchPage([item("old", "root-a")], null, 1),
        searchPage([item("new", "root-a")], null, 2),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("first query"));
    await waitFor(() => expect(result.current.searchStatus).toBe("loading"), {
      timeout: 600,
    });

    // Wait for the first search to be in flight
    const firstCalls = host.calls.filter(
      (call) => call.command === "search_items",
    );
    expect(firstCalls).toHaveLength(1);

    // Change to second query - this will trigger a new search after debounce
    act(() => result.current.setSearch("second query"));

    // Wait for debounce (200ms) and second search to start
    await new Promise((resolve) => setTimeout(resolve, 300));

    // Verify the second search has been called
    const secondCalls = host.calls.filter(
      (call) => call.command === "search_items",
    );
    expect(secondCalls).toHaveLength(2);

    // Now release the first gate - it should be ignored due to sequence check
    releaseFirst();

    // Wait for completions
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 1000,
    });

    // Only the new results should appear
    expect(result.current.searchItems.map((entry) => entry.id)).toEqual([
      "new",
    ]);
    expect(result.current.appliedSearch).toBe("second query");
  });

  it("useCatalogSession_ClearSearch_ClearsImmediatelyIgnoresLateReplies", async () => {
    let releaseLate!: () => void;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });

    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchDeferQueue: [lateGate],
      searchQueue: [searchPage([item("late", "root-a")], null, 1)],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("pending query"));

    // Wait for the search to be in flight (status loading, 1 call)
    await waitFor(() => expect(result.current.searchStatus).toBe("loading"), {
      timeout: 600,
    });
    const searchCalls = host.calls.filter(
      (call) => call.command === "search_items",
    );
    expect(searchCalls).toHaveLength(1);

    // Now clear while the first is still deferred
    act(() => result.current.setSearch(""));

    expect(result.current.searchStatus).toBe("idle");
    expect(result.current.searchItems).toHaveLength(0);

    releaseLate();
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.searchItems).toHaveLength(0);
    expect(result.current.searchStatus).toBe("idle");
  });

  it("useCatalogSession_NonInvalidError_HandlesAndRetrySearchRecovers", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        { code: "BRIDGE_ERROR", message: "Temporary failure", retryable: true },
        searchPage([item("recovered", "root-a")], null, 1),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("failing query"));
    await waitFor(() => expect(result.current.searchStatus).toBe("error"), {
      timeout: 600,
    });

    expect(result.current.searchError).toBe("Temporary failure");
    expect(result.current.searchErrorCode).toBe("BRIDGE_ERROR");
    expect(result.current.appliedSearch).toBe("failing query");

    host.update({
      searchQueue: [searchPage([item("recovered", "root-a")], null, 1)],
    });
    await act(() => result.current.retrySearch());

    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    expect(result.current.searchItems.map((entry) => entry.id)).toEqual([
      "recovered",
    ]);
    expect(result.current.searchError).toBe("");
  });

  it("useCatalogSession_InvalidRequestAfterResult_RollsBackSnapshot", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        searchPage([item("good", "root-a")], null, 1),
        {
          code: "INVALID_REQUEST",
          message: "Invalid query syntax",
          retryable: false,
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("valid query"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    expect(result.current.searchItems.map((entry) => entry.id)).toEqual([
      "good",
    ]);
    expect(result.current.searchStatus).toBe("ready");

    act(() => result.current.setSearch("invalid query"));
    await waitFor(
      () =>
        expect(result.current.searchQueryError).toBe("Invalid query syntax"),
      { timeout: 800 },
    );

    // The INVALID_REQUEST with a previous snapshot restores that state and
    // sets queryError/queryErrorCode from the snapshot path
    expect(result.current.searchStatus).toBe("ready");
    expect(result.current.searchItems.map((entry) => entry.id)).toContain(
      "good",
    );
    expect(result.current.searchError).toBe("");
    expect(result.current.searchQueryError).toBe("Invalid query syntax");
    expect(result.current.searchFeedback).toBe("");
  });

  it("useCatalogSession_NextSearchPage_LoadsDedupedWithUpdatedCursor", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        searchPage([item("p1", "root-a")], "cursor-page-2", 5),
        searchPage(
          [item("p1", "root-a"), item("p2", "root-a")],
          "cursor-page-3",
          undefined,
          {
            "root-a": [folder("root-a", "")],
          },
        ),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("paging test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    expect(result.current.searchNextCursor).toBe("cursor-page-2");
    expect(result.current.searchItems.map((e) => e.id)).toEqual(["p1"]);

    await act(() => result.current.loadMoreSearch());

    await waitFor(
      () => expect(result.current.searchNextCursor).toBe("cursor-page-3"),
      {
        timeout: 600,
      },
    );
    expect(result.current.searchItems.map((e) => e.id)).toEqual(["p1", "p2"]);
    expect(result.current.searchPageStatus).toBe("idle");
    expect(result.current.searchTrails).toMatchObject({
      "root-a": [{ id: "root-a", name: "root-a" }],
    });
  });

  it("useCatalogSession_PreviousSearchPage_LoadsWithLocateCursorKind", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("target", "root-a")],
      children: { "root-a": [folder("target", "root-a")] },
      items: [],
      searchQueue: [searchPage([item("s1", "target")], null, 3, {})],
      locateQueue: [
        // First locate: reveal in openSearchResultFolder (mode "browse") finds
        // the anchor so the destination opens focused on it.
        {
          found: true,
          items: [item("anchor", "target")],
          totalItems: 10,
          startIndex: 2,
          revision: 1,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        },
        // Second locate: returnToSearch restore (mode "search") returns the
        // locate window around the anchor with a previous cursor.
        {
          found: true,
          items: [item("anchor", "target"), item("s2", "target")],
          totalItems: 10,
          startIndex: 2,
          revision: 1,
          previousCursor: "prev-c",
          nextCursor: "next-c",
          folderTrails: {},
        },
        // Third locate: loadPreviousSearch (mode "search", previous direction).
        {
          found: true,
          items: [item("prev1", "target"), item("anchor", "target")],
          totalItems: 10,
          startIndex: 0,
          revision: 1,
          previousCursor: null,
          nextCursor: "next-c",
          folderTrails: {},
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    // First: search with searchItems (cursorKind = "search")
    act(() => result.current.setSearch("test query"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    expect(result.current.searchPreviousCursor).toBe(null);

    // Open result to record return point
    act(() => result.current.openSearchResultFolder("target", "anchor", true));
    await waitFor(() => expect(result.current.selected).toBe("target"), {
      timeout: 600,
    });

    // Return to search: locate with itemId, gets locate cursors
    act(() => result.current.returnToSearch());
    await waitFor(
      () => expect(result.current.searchPreviousCursor).toBe("prev-c"),
      {
        timeout: 800,
      },
    );
    expect(result.current.searchNextCursor).toBe("next-c");

    // Load previous page with locate cursorKind
    await act(() => result.current.loadPreviousSearch());

    await waitFor(
      () =>
        expect(result.current.searchItems.map((e) => e.id)).toContain("prev1"),
      {
        timeout: 600,
      },
    );
    expect(result.current.searchPageDirection).toBe("previous");
  });

  it("useCatalogSession_PageLoadError_RetriesFailedDirection", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        searchPage([item("first", "root-a")], "cursor-2", 3),
        {
          code: "BRIDGE_ERROR",
          message: "Page read failed",
          retryable: true,
        },
        searchPage(
          [item("first", "root-a"), item("second", "root-a")],
          null,
          undefined,
        ),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("error test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    await act(() => result.current.loadMoreSearch());
    await waitFor(() => expect(result.current.searchPageStatus).toBe("error"), {
      timeout: 600,
    });
    expect(result.current.searchPageError).toBe("Page read failed");

    host.update({
      searchQueue: [
        searchPage(
          [item("first", "root-a"), item("second", "root-a")],
          null,
          undefined,
        ),
      ],
    });
    await act(() => result.current.retrySearchPage());

    await waitFor(() => expect(result.current.searchPageStatus).toBe("idle"), {
      timeout: 600,
    });
    expect(result.current.searchItems.map((e) => e.id)).toEqual([
      "first",
      "second",
    ]);
    expect(result.current.searchPageError).toBe("");
  });

  const pageAtRevision = (
    items: ItemSummary[],
    nextCursor: string | null,
    revision: number,
  ): SearchItemsPayload => ({
    items,
    nextCursor,
    totalMatches: items.length,
    folderTrails: {},
    revision,
  });

  it("useCatalogSession_PageRevisionMismatch_ReloadsPageOneWithRefreshedFeedback", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        pageAtRevision([item("first", "root-a")], "cursor-2", 1),
        // The next page reports a newer revision: the window is stale.
        pageAtRevision([item("second", "root-a")], null, 2),
        // The refreshed page one at the current revision.
        pageAtRevision([item("fresh", "root-a")], null, 2),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("stale test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    await act(() => result.current.loadMoreSearch());

    await waitFor(
      () =>
        expect(result.current.searchFeedback).toBe(
          "Library changed. Results refreshed.",
        ),
      {
        timeout: 600,
      },
    );
    expect(result.current.searchStalePaused).toBe(true);
    // Page one was reloaded at the current revision.
    await waitFor(() =>
      expect(result.current.searchItems.map((e) => e.id)).toContain("fresh"),
    );
  });

  it("useCatalogSession_RetrySearch_ClearsStalePausedAndReloads", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        pageAtRevision([item("first", "root-a")], "cursor-2", 1),
        pageAtRevision([item("second", "root-a")], null, 2),
        pageAtRevision([item("fresh", "root-a")], null, 2),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("stale test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    await act(() => result.current.loadMoreSearch());
    await waitFor(() => expect(result.current.searchStalePaused).toBe(true), {
      timeout: 600,
    });

    host.update({
      searchQueue: [pageAtRevision([item("retry", "root-a")], null, 2)],
    });
    await act(() => result.current.retrySearch());

    await waitFor(() => expect(result.current.searchStalePaused).toBe(false), {
      timeout: 600,
    });
  });

  it("useCatalogSession_StaleCursorError_RefreshesResults", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        pageAtRevision([item("first", "root-a")], "cursor-2", 1),
        {
          code: "STALE_CURSOR",
          message: "Cursor is stale",
          retryable: false,
        },
        pageAtRevision([item("fresh", "root-a")], null, 1),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("stale cursor"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    await act(() => result.current.loadMoreSearch());

    await waitFor(
      () =>
        expect(result.current.searchFeedback).toBe(
          "Library changed. Results refreshed.",
        ),
      {
        timeout: 600,
      },
    );
    expect(result.current.searchStalePaused).toBe(true);
  });

  it("useCatalogSession_MissingRestoreItem_FallsBackToPageOneWithMissingFeedback", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("target", "root-a")],
      children: { "root-a": [folder("target", "root-a")] },
      items: [],
      searchQueue: [
        // Initial search page.
        searchPage([item("s1", "target")], null, 3, {}),
        // The refreshed page one after the missing restore.
        searchPage([item("fresh", "target")], null, 1, {}),
      ],
      locateQueue: [
        // First locate: reveal in openSearchResultFolder (mode "browse") finds
        // the anchor so the destination opens focused on it.
        {
          found: true,
          items: [item("anchor", "target")],
          totalItems: 3,
          startIndex: 1,
          revision: 1,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        },
        // Second locate: returnToSearch restore (mode "search") reports the
        // anchor is gone, so the hook falls back to a refreshed page one.
        {
          found: false,
          items: [],
          totalItems: 0,
          startIndex: 0,
          revision: 1,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("missing test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });

    act(() => result.current.openSearchResultFolder("target", "anchor", true));
    await waitFor(() => expect(result.current.selected).toBe("target"), {
      timeout: 600,
    });

    // The restore locate (second queue entry) reports found:false, so the hook
    // falls back to a refreshed page one with missing-item feedback.
    act(() => result.current.returnToSearch());

    await waitFor(() =>
      expect(result.current.searchFeedback).toBe(
        "This photo is no longer in the search results.",
      ),
    );
    await waitFor(() =>
      expect(result.current.searchItems.map((e) => e.id)).toContain("fresh"),
    );
  });

  it("useCatalogSession_QueryClearedMidRestore_DropsLateRestoreReply", async () => {
    let releaseLocate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseLocate = resolve;
    });
    const host = harness({
      status: okStatus(),
      folders: [folder("target", "root-a")],
      children: { "root-a": [folder("target", "root-a")] },
      items: [],
      searchQueue: [searchPage([item("s1", "target")], null, 3, {})],
      locateQueue: [
        // The restore locate (mode "search") replies with a located window;
        // it is gated so the reply can arrive after the query is cleared.
        {
          found: true,
          items: [item("anchor", "target")],
          totalItems: 3,
          startIndex: 1,
          revision: 1,
          previousCursor: "prev-c",
          nextCursor: "next-c",
          folderTrails: {},
        },
      ],
      locateDeferQueue: [gate],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("drop test"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    // destination=false records the return point without a reveal locate, so
    // the restore below owns the single gated locate call.
    act(() => result.current.openSearchResultFolder("target", "anchor", false));
    await waitFor(() => expect(result.current.selected).toBe("target"), {
      timeout: 600,
    });

    // Start the restore; its locate reply is gated.
    act(() => result.current.returnToSearch());

    // Wait for BOTH the selection to complete AND the locate call to start.
    // returnToSearch starts selectFolder("root-a") which must settle before
    // we can safely clear the input, otherwise queued effects can publish
    // appliedSearch and make the test flaky on slower CI.
    await waitFor(
      () => {
        expect(result.current.selected).toBe("root-a");
        expect(
          host.calls.filter((call) => call.command === "locate_catalog_item"),
        ).toHaveLength(1);
      },
      { timeout: 600 },
    );

    // Optionally assert the search status is loading while the gate is held.
    expect(result.current.searchStatus).toBe("loading");

    // Clearing the input mid-restore cancels it and clears the restoring flag.
    act(() => result.current.setSearch(""));
    expect(result.current.searchRestoring).toBe(false);

    // Release the gate inside act and flush microtasks so the late reply is
    // processed deterministically before the assertions below.
    await act(async () => {
      releaseLocate();
      await Promise.resolve();
      await Promise.resolve();
    });
    // The late reply must not republish a located window or repopulate items.
    expect(result.current.searchRestoring).toBe(false);
    expect(result.current.searchItems).toEqual([]);
    expect(result.current.searchPreviousCursor).toBe(null);
    expect(result.current.searchNextCursor).toBe(null);
    expect(result.current.searchApplied).toBeNull();
    expect(result.current.searchStatus).toBe("idle");
  });

  it("useCatalogSession_InputEdited_ClearsFeedback", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      searchQueue: [
        // Page one with a next cursor.
        pageAtRevision([item("first", "root-a")], "cursor-2", 1),
        // The next page reports a newer revision: the window is stale and sets
        // the refreshed feedback.
        pageAtRevision([item("second", "root-a")], null, 2),
        // The refreshed page one after the stale reload.
        pageAtRevision([item("fresh", "root-a")], null, 2),
        // A later query so editing the input re-runs the search.
        searchPage([item("third", "root-a")], null, 1),
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("stale query"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    await act(() => result.current.loadMoreSearch());
    await waitFor(() =>
      expect(result.current.searchFeedback).toBe(
        "Library changed. Results refreshed.",
      ),
    );

    // Editing the input clears the feedback.
    act(() => result.current.setSearch("edited query"));
    expect(result.current.searchFeedback).toBe("");
  });

  it("useCatalogSession_LocatePageNewerRevision_RefreshesResults", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("target", "root-a")],
      children: { "root-a": [folder("target", "root-a")] },
      items: [],
      searchQueue: [
        // Initial search page (cursorKind "search").
        searchPage([item("s1", "target")], null, 3, {}),
      ],
      locateQueue: [
        // Reveal locate in openSearchResultFolder (mode "browse").
        {
          found: true,
          items: [item("anchor", "target")],
          totalItems: 3,
          startIndex: 1,
          revision: 1,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        },
        // Restore locate (mode "search") establishes a locate window.
        {
          found: true,
          items: [item("anchor", "target")],
          totalItems: 3,
          startIndex: 1,
          revision: 1,
          previousCursor: null,
          nextCursor: "next-c",
          folderTrails: {},
        },
        // loadMoreSearch locate page reports a newer revision: the anchored
        // window is stale and is recovered by re-locating the anchor.
        {
          found: true,
          items: [item("later", "target")],
          totalItems: 3,
          startIndex: 2,
          revision: 2,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        },
        // The anchor re-locate succeeds at the current revision, republishing
        // the window around the anchor.
        {
          found: true,
          items: [item("anchor", "target"), item("later", "target")],
          totalItems: 3,
          startIndex: 1,
          revision: 2,
          previousCursor: null,
          nextCursor: "next-c2",
          folderTrails: {},
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    act(() => result.current.setSearch("locate stale"));
    await waitFor(() => expect(result.current.searchStatus).toBe("ready"), {
      timeout: 600,
    });
    act(() => result.current.openSearchResultFolder("target", "anchor", true));
    await waitFor(() => expect(result.current.selected).toBe("target"), {
      timeout: 600,
    });
    act(() => result.current.returnToSearch());
    await waitFor(
      () => expect(result.current.searchNextCursor).toBe("next-c"),
      {
        timeout: 600,
      },
    );

    // The next locate page reports a newer revision, so the anchored window is
    // stale; the hook re-locates the anchor and republishes at the new revision.
    await act(() => result.current.loadMoreSearch());

    await waitFor(() => expect(result.current.searchRevision).toBe(2), {
      timeout: 600,
    });
    expect(result.current.searchNextCursor).toBe("next-c2");
    expect(result.current.searchStalePaused).toBe(false);
  });
});

describe("bootstrap status and error paths", () => {
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a")],
  });

  it("useCatalogSession_CorruptStore_EntersRecoveryRequired", async () => {
    const host = harness({
      status: {
        status: "recoveryRequired",
        store: { state: "corrupt", schemaVersion: 1, detail: "Store damaged" },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("recoveryRequired"));
    expect(result.current.error).toBe("Store damaged");
  });

  it("useCatalogSession_CorruptStoreWithoutDetail_UsesDefaultMessage", async () => {
    const host = harness({
      status: {
        status: "recoveryRequired",
        store: { state: "corrupt", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("recoveryRequired"));
    expect(result.current.error).toBe(
      "The library store is damaged. Keep a copy and start a new library.",
    );
  });

  it("useCatalogSession_UnopenableStore_EntersUnavailable", async () => {
    const host = harness({
      status: {
        status: "unavailable",
        store: {
          state: "unavailable",
          schemaVersion: 1,
          detail: "Open failed",
        },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("unavailable"));
    expect(result.current.error).toBe("Open failed");
  });

  it("useCatalogSession_UnavailableStoreWithoutDetail_UsesDefaultMessage", async () => {
    const host = harness({
      status: {
        status: "unavailable",
        store: { state: "unavailable", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [],
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("unavailable"));
    expect(result.current.error).toBe(
      "The library store cannot be opened. Try again.",
    );
  });

  it("useCatalogSession_StatusReadRejectsDuringBootstrap_EntersError", async () => {
    const host = harness({
      status: okStatus(),
      statusErrorQueue: [
        {
          code: "CATALOG_IO_ERROR",
          message: "Status read failed",
          retryable: true,
        },
      ],
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("error"));
    expect(result.current.error).toBe("Status read failed");
  });

  it("useCatalogSession_RootFolderPageRejectsDuringLoadRoot_EntersError", async () => {
    const host = harness({
      status: okStatus(),
      rootFoldersError: {
        "source-a": {
          code: "CATALOG_IO_ERROR",
          message: "Root page failed",
          retryable: true,
        },
      },
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("error"));
    expect(result.current.error).toBe("Root page failed");
  });
});

describe("navigation and recovery actions", () => {
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a"), root("b")],
  });

  it("useCatalogSession_SwitchRootStatusRejects_ClearsNavigationOwner", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("sub-b", "root-b")],
      items: [item("b1", "root-b")],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    // The next catalog_status (for the switch) rejects; switchRoot re-throws
    // but must have cleared the navigation owner it claimed.
    host.update({
      statusErrorQueue: [
        {
          code: "CATALOG_IO_ERROR",
          message: "Switch status failed",
          retryable: true,
        },
      ],
    });
    await act(async () => {
      await expect(result.current.switchRoot("source-b")).rejects.toMatchObject(
        {
          code: "CATALOG_IO_ERROR",
          message: "Switch status failed",
        },
      );
    });
    expect(result.current.root?.sourceId).toBe("source-a");

    // The rejection cleared the navigation owner, so a subsequent switch to the
    // same source succeeds and selects it.
    await act(() => result.current.switchRoot("source-b"));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-b"));
  });

  it("useCatalogSession_SwitchRootMissingSource_SetsError", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    // A status whose roots omit source-b makes the switch target vanish.
    host.update({
      status: {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [root("a")],
      },
    });
    await act(() => result.current.switchRoot("source-b"));
    expect(result.current.error).toBe("This library entry no longer exists.");
  });

  it("useCatalogSession_OpenOverlap_SwitchesConflictingRootAndClearsOverlap", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("sub-b", "root-b")],
      items: [item("b1", "root-b")],
      addError: {
        code: "SOURCE_OVERLAPS",
        message: "Library overlaps",
        retryable: false,
        conflict: {
          sourceId: "source-b",
          displayName: "Library b",
          relation: "contains",
        },
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.overlap).toMatchObject({ sourceId: "source-b" });

    await act(() => result.current.openOverlap());
    expect(result.current.overlap).toBeNull();
    expect(result.current.root?.sourceId).toBe("source-b");
  });

  it("useCatalogSession_RebuildSuccess_CallsRebuildCatalogAndRebootstrapsResettingBusy", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.rebuild());
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBe("");
    // rebuild_catalog was invoked; bootstrap re-ran and kept us ready.
    expect(host.calls.some((call) => call.command === "rebuild_catalog")).toBe(
      true,
    );
  });

  it("useCatalogSession_RebuildRejection_SetsErrorAndResetsBusy", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
      rebuildError: {
        code: "CATALOG_IO_ERROR",
        message: "Rebuild failed",
        retryable: true,
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.rebuild());
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBe("Rebuild failed");
  });

  it("useCatalogSession_RetryRecoveryWithoutBanner_IsNoOp", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    const statusCallsBefore = host.calls.filter(
      (call) => call.command === "catalog_status",
    ).length;
    // No recovery banner: retryRecovery is a no-op and must not throw or read.
    await act(() => result.current.retryRecovery());
    expect(result.current.phase).toBe("ready");
    expect(
      host.calls.filter((call) => call.command === "catalog_status").length,
    ).toBe(statusCallsBefore);
  });

  it("useCatalogSession_FolderMoreRecovery_RetryLoadsMoreChildren", async () => {
    const host = harness({
      status: okStatus(),
      folders: [folder("folder-x", "root-a")],
      items: [],
      pages: {
        "folder-x": [[folder("c1", "folder-x")], [folder("c2", "folder-x")]],
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    // Expand folder-x so a child page exists with a next cursor.
    await act(() => result.current.expandFolder("folder-x"));
    expect(result.current.folderCursors?.["folder-x"]).toBeDefined();

    // Set an error for folder-x's child page and call loadMoreFolders to
    // publish a "more" recovery.
    host.update({
      foldersError: {
        "folder-x": {
          code: "CATALOG_IO_ERROR",
          message: "Child page failed",
          retryable: true,
        },
      },
    });
    await act(() => result.current.loadMoreFolders("folder-x"));
    expect(result.current.recovery).toMatchObject({
      kind: "folder",
      folderId: "folder-x",
      more: true,
      read: "children",
    });

    // Clear the error and retry the recovery.
    host.update({ foldersError: {} });
    await act(() => result.current.retryRecovery());
    await waitFor(() => expect(result.current.recovery).toBeNull());
    // The page-2 child is now loaded.
    const children = result.current.library.folders.filter(
      (f) => f.parentId === "folder-x",
    );
    expect(children.map((f) => f.id)).toContain("c2");
    // list_folders was called with the cursor from page 1.
    const cursorCall = host.calls.find(
      (call) =>
        call.command === "list_folders" &&
        call.args?.parentId === "folder-x" &&
        call.args?.cursor,
    );
    expect(cursorCall).toBeDefined();
  });
});

describe("import registration error branches", () => {
  const okStatus = (): CatalogStatusPayload => ({
    status: "ok",
    store: { state: "ready", schemaVersion: 1 },
    capabilities: { fileActions: false, multipleRoots: true },
    roots: [root("a")],
  });

  it("useCatalogSession_AddFolderWhilePickerBusy_Notifies", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [
        {
          code: "PICKER_BUSY",
          message: "The folder picker is already open.",
          retryable: false,
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.notice).toBe("The folder picker is already open.");
    expect(result.current.error).toBe("");
    expect(result.current.busy).toBe(false);
  });

  it("useCatalogSession_RegisteredLibraryMissingFromFreshRoots_Errors", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      // Registration succeeds, but the follow-up status (same okStatus roots)
      // does not include the new source, so afterRegistration reports it gone.
      addQueue: [
        {
          status: "registered",
          created: true,
          rootIdentity: "same",
          source: {
            id: "source-new",
            displayName: "Library new",
            rootFolderId: "root-new",
            availability: "available",
            scanState: "idle",
            revision: 1,
          },
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.error).toBe("This library entry no longer exists.");
    expect(result.current.busy).toBe(false);
  });

  it("useCatalogSession_ConfirmReplacementNeedsConfirmationAgain_RepromptsReplacement", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [
        {
          code: "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
          message: "A different folder is at this location.",
          retryable: false,
          replacementToken: "token-1",
        },
        // confirmReplacement needs confirmation again with a fresh token.
        {
          code: "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
          message: "Confirm the replacement again.",
          retryable: false,
          replacementToken: "token-2",
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.replacement?.token).toBe("token-1");

    await act(() => result.current.confirmReplacement());
    // The second REQUIRES_CONFIRMATION re-sets the replacement with token-2.
    expect(result.current.replacement?.token).toBe("token-2");
    expect(result.current.busy).toBe(false);
  });

  it("useCatalogSession_GenericConfirmReplacementFailure_SetsError", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [
        {
          code: "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
          message: "A different folder is at this location.",
          retryable: false,
          replacementToken: "token-1",
        },
        {
          code: "CATALOG_IO_ERROR",
          message: "Replacement failed",
          retryable: true,
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.replacement?.token).toBe("token-1");

    await act(() => result.current.confirmReplacement());
    expect(result.current.replacement).toBeNull();
    expect(result.current.error).toBe("Replacement failed");
    expect(result.current.busy).toBe(false);
  });

  it("useCatalogSession_CachedReplacement_DismissesWithoutCallingBridge", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      addQueue: [
        {
          code: "SOURCE_REPLACEMENT_REQUIRES_CONFIRMATION",
          message: "A different folder is at this location.",
          retryable: false,
          replacementToken: "token-1",
        },
      ],
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.addFolder());
    expect(result.current.replacement?.token).toBe("token-1");

    act(() => result.current.dismissReplacement());
    expect(result.current.replacement).toBeNull();
  });

  it("useCatalogSession_StartScanRejects_PublishesStartupRecovery", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      scanError: {
        code: "CATALOG_IO_ERROR",
        message: "Scan could not start",
        retryable: true,
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.retryImport());
    expect(result.current.recovery).toMatchObject({
      kind: "startup",
      sourceId: "source-a",
      message: "Scan could not start",
    });
  });

  it("useCatalogSession_StartupRecoveryRetry_RerunsBootstrap", async () => {
    const host = harness({
      status: okStatus(),
      folders: [],
      items: [item("item-a", "root-a")],
      scanError: {
        code: "CATALOG_IO_ERROR",
        message: "Scan could not start",
        retryable: true,
      },
    });
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.phase).toBe("ready"));

    await act(() => result.current.retryImport());
    expect(result.current.recovery?.kind).toBe("startup");

    const statusCallsBefore = host.calls.filter(
      (call) => call.command === "catalog_status",
    ).length;
    // A startup recovery retries by re-running bootstrap, which re-reads the
    // catalog status.
    await act(() => result.current.retryRecovery());
    expect(
      host.calls.filter((call) => call.command === "catalog_status").length,
    ).toBeGreaterThan(statusCallsBefore);
    expect(result.current.phase).toBe("ready");
  });
});
