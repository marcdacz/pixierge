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
  type RootSummary,
  type ScanEvent,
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
          return {
            status: "rebuilt",
            backupFileName: "catalog.corrupt-x.sqlite3",
            store: { state: "ready", schemaVersion: 1 },
            roots: [],
          };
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
  it("reopens the remembered library with a bounded page", async () => {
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

  it("clears a stale preference and opens the first root", async () => {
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

  it("shows the Add state for an empty catalog", async () => {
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
  it("registers a new folder and starts exactly one explicit scan", async () => {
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

  it("caches a replacement candidate and confirms without scanning", async () => {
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
  it("applies only the visible library's frames, cancels once and retries explicitly", async () => {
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

  it("switches roots from the sidebar and keeps each library's scan state", async () => {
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

  it("selects another root from its folder id, exactly like the sidebar", async () => {
    const host = twoRoots();
    const { result } = renderHook(() => useCatalogSession(true, host.bridge));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-a"));
    await act(() => result.current.selectFolder("root-b"));
    await waitFor(() => expect(result.current.root?.sourceId).toBe("source-b"));
    expect(result.current.selected).toBe("root-b");
  });
});

describe("picker outcomes", () => {
  it("treats a cancelled picker as a no-op notice", async () => {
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

  it("names the overlapping library and opens it without writing", async () => {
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

  it("shows a retryable access failure without changing the library", async () => {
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
  it("keeps the approved unsupported count for the distinct empty state", async () => {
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
  it("leaves the empty phase once the terminal commit is persisted", async () => {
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
  it("loads children only on expand and drops a page from a previous root", async () => {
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

  it("reopens the remembered folder through its bounded child pages", async () => {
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

  it("falls back to the root when the remembered folder is gone", async () => {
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

  it("discards a malformed preference instead of guessing", async () => {
    localStorage.setItem(LAST_FOLDER_KEY, "{not-json");
    const harnessHost = host();
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
  });

  it("ignores a preference that belongs to another library", async () => {
    remember(SOURCE_B);
    const harnessHost = host();
    const { result } = renderHook(() =>
      useCatalogSession(true, harnessHost.bridge),
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.selected).toBe(ROOT);
    expect(localStorage.getItem(LAST_FOLDER_KEY)).toBeNull();
  });

  it("stores catalog ids and ancestors, and clears them at the root or a switch", async () => {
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

  it("follows the cursor on each known level only", async () => {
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

  it("falls back when the id is on no page of a known level", async () => {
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

  it("stops on a repeated cursor instead of spinning", async () => {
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

  it("stops immediately when the restore is cancelled", async () => {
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

  it("keeps a terminal that arrives before scan_source returns", async () => {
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

  it("does not let a late cancel reply replace a terminal", async () => {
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

  it("ignores a superseded job's terminal for the same source", async () => {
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

  it("does not let a hidden terminal cancel a root switch", async () => {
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

  it("publishes only the last folder click when reads reverse", async () => {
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

  it("keeps the preference when the page budget ends the search", async () => {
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
  it("restores cancelled, partial and failed run states from the catalog", async () => {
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

  it("keeps partial reasons and a failed reason on the scan", async () => {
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

  it("scopes a failed folder read to that folder and retries it", async () => {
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

  it("does not let a late child-page failure replace a newer folder's recovery", async () => {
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

  it("does not let an unrelated child page clear the current folder's recovery", async () => {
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

  it("clears the banner when the failed folder itself finally loads", async () => {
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

  it("keeps the item-read error when the same folder's older child page succeeds", async () => {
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

  it("keeps a scan banner when a stale folder read answers afterwards", async () => {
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

  it("reconciles a notRunning cancel from the persisted terminal run", async () => {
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

  it("does not let a superseded terminal refresh clear newer recovery", async () => {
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

  it("does not publish a late refresh over a newer folder selection", async () => {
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

  it("does not let a late refresh failure replace a newer folder error", async () => {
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

  it("loads the last of two reverse-resolving root switches", async () => {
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

  it("retries a failed child-folder page instead of the picker", async () => {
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

  it("marks a scan:error as unfinalised rather than a saved failure", async () => {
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

  it("keeps a terminal delivered during cancel reconciliation", async () => {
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

  it("does not accept a persisted run with a different run id", async () => {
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

  it("keeps cancel pending while the persisted run is nonterminal", async () => {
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

  it("suppresses recovery from a superseded refresh rejection", async () => {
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

  it("prevents an older loadRoot from publishing after a switch claim", async () => {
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

  it("retries the exact failed Load more page with its cursor", async () => {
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
  it("resets on a new job before a normally finalised failure", async () => {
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

  it("clears a pending cancel when its terminal arrives after the handler returns", async () => {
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

  it("keeps a pending cancel scoped to its own job and root", async () => {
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

  it("an in-flight older load cannot publish while the switch is still gated", async () => {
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

  it("an in-flight older rejection cannot publish after a switch owns navigation", async () => {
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

  it("keeps the refresh pending and reads the folder that settles", async () => {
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

  it("keeps the failed folder's Retry when the queued refresh rejects", async () => {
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

  it("refreshes only the folder the last rapid selection settles on", async () => {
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

  it("runs one refresh for repeated terminal events behind one selection", async () => {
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

  it("reads the folder on screen when the superseding selection fails", async () => {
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

  it("keeps the newest folder remembered when an older child page answers last", async () => {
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

  it("refreshes the folder on screen when the parked refresh loses to a failed selection", async () => {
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

  it("re-reads the settled folder when the parked refresh loses to a successful selection", async () => {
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

  it("retains a rejected refresh across a successful selection instead of losing it", async () => {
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

  it("keeps a folder Retry that failed before the terminal arrived", async () => {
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

  it("does not replace a folder Retry with a library refresh Retry", async () => {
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

  it("publishes one library Retry for a genuine refresh failure and does not spin", async () => {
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
