import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaBrowserSession } from "./browser";
import { ResultBreadcrumbs } from "./components/result-breadcrumbs";
import type {
  ErrorEnvelope,
  FolderSummary,
  ItemSummary,
  RootSummary,
  SearchItemsPayload,
} from "./catalog-bridge";

// Production session + bridge + UI against a stubbed host at the
// IPC boundary only. The fixture mirrors the approved contract tree plus a
// folder with paged direct items.

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61";
const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e64";
const ALPINE = "0193b1a2-3b22-7d42-9f33-4d5e6f708192";
const YEAR = "0193b1a2-4c33-7e53-a044-5e6f708192a3";
const CAFE = "0193b1a3-5d44-7f64-b155-6f708192a3b4";
const LATER = "0193b1a3-7f66-7a86-c377-8193a4b5c6d7";

const item = (id: string, folderId: string, name: string): ItemSummary => ({
  id,
  folderId,
  name,
  extension: name.split(".").pop()?.toLowerCase() ?? "jpg",
  byteSize: 1024,
  modifiedAt: "2026-12-10T22:41:07Z",
});

const ITEM_A = item(
  "0193b1a4-6e55-7085-8266-7081a3b4c5d1",
  ALPINE,
  "Mountain.JPG",
);
const ITEM_B = item(
  "0193b1a4-8a77-72a7-a488-92a3b4c5d6e2",
  ALPINE,
  "beach.jpg",
);
const ITEM_C = item(
  "0193b1a4-9b88-73b8-b599-a3b4c5d6e7f3",
  YEAR,
  "mountain.jpg",
);
const ITEM_D = item("0193b1a4-ac99-74c9-c6aa-b4c5d6e7f804", YEAR, "snow.png");
const ITEM_E = item("0193b1a4-bdaa-75da-d7bb-c5d6e7f80915", CAFE, "beach.jpg");
const ITEM_F = item("0193b1a4-cebb-76eb-e8cc-d6e7f8091a26", CAFE, "Café.jpg");
const ITEM_G = item("0193b1a4-dfcc-77fc-f9dd-e7f8091a2b37", ROOT, "cover.jpg");
const ITEM_LATE = item(
  "0193b1a4-e0dd-780d-a0ee-f8091a2b3c48",
  LATER,
  "late-target.jpg",
);
const ITEM_OUTSIDE = item(
  "0193b1a4-f1ee-791e-b1ff-091a2b3c4d59",
  "0193b1a5-0000-7000-8000-000000000001",
  "mountain-outside.jpg",
);

const folder = (
  id: string,
  parentId: string | null,
  name: string,
  overrides: Partial<FolderSummary> = {},
): FolderSummary => ({
  id,
  parentId,
  name,
  relativePath: name,
  depth: 1,
  childFolderCount: 0,
  itemCount: 0,
  descendantItemCount: 0,
  ...overrides,
});

const folders: FolderSummary[] = [
  folder(ALPINE, ROOT, "Alpine", {
    childFolderCount: 1,
    itemCount: 2,
    descendantItemCount: 4,
  }),
  folder(YEAR, ALPINE, "2024", {
    relativePath: "Alpine/2024",
    depth: 2,
    itemCount: 2,
    descendantItemCount: 2,
  }),
  folder(CAFE, ROOT, "Café", {
    itemCount: 2,
    descendantItemCount: 2,
  }),
  folder(LATER, ROOT, "Later", {
    itemCount: 2,
    descendantItemCount: 2,
  }),
];

const rootRow: RootSummary = {
  sourceId: SOURCE,
  displayName: "Pictures",
  rootFolderId: ROOT,
  availability: "available",
  scanState: "completed",
  revision: 7,
  folderCount: 4,
  itemCount: 7,
  lastScan: null,
};

const itemsByFolder: Record<string, ItemSummary[]> = {
  [ROOT]: [ITEM_G],
  [ALPINE]: [ITEM_A, ITEM_B],
  [YEAR]: [ITEM_C, ITEM_D],
  [CAFE]: [ITEM_E, ITEM_F],
  [LATER]: [ITEM_LATE],
};

function defaultTrail(folderId: string): { id: string; name: string }[] {
  const byId = new Map(folders.map((entry) => [entry.id, entry]));
  const trail: { id: string; name: string }[] = [];
  const seen = new Set<string>();
  let current = byId.get(folderId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    trail.unshift({ id: current.id, name: current.name });
    current = current.parentId
      ? byId.get(current.parentId)
      : current.parentId === ROOT
        ? undefined
        : undefined;
  }
  if (!trail.length || trail[0].id !== ROOT) {
    trail.unshift({ id: ROOT, name: "Pictures" });
  }
  return trail;
}

function subtree(folderId: string): Set<string> {
  const ids = new Set<string>([folderId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of folders) {
      if (entry.parentId && ids.has(entry.parentId) && !ids.has(entry.id)) {
        ids.add(entry.id);
        changed = true;
      }
    }
  }
  return ids;
}

function segmentMatches(name: string, pattern: string): boolean {
  const escaped = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`, "u").test(name);
}

type HostState = {
  calls: Array<{ command: string; args?: Record<string, unknown> }>;
  searchImpl?: (
    args: Record<string, unknown>,
    call: number,
  ) => unknown | Promise<unknown>;
  locateImpl?: (
    args: Record<string, unknown>,
    call: number,
  ) => unknown | Promise<unknown>;
  listItemsImpl?: (
    args: Record<string, unknown>,
    call: number,
    fallback: () => unknown,
  ) => unknown | Promise<unknown>;
  searchCalls: Array<Record<string, unknown>>;
  locateCalls: Array<Record<string, unknown>>;
  listItemsCalls: Array<Record<string, unknown>>;
  itemPages?: Record<string, ItemSummary[][]>;
  searchError?: ErrorEnvelope;
  statusPayload?: {
    status: "ok" | "recoveryRequired" | "unavailable";
    store: { state: string; schemaVersion: number | null; detail?: string };
    capabilities: { fileActions: boolean; multipleRoots: boolean };
    roots: RootSummary[];
  };
  emit?: (event: string, payload: unknown) => void;
};

const host: HostState = {
  calls: [],
  searchCalls: [],
  locateCalls: [],
  listItemsCalls: [],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let nextCallback = 1;
const callbacks = new Map<number, (event: unknown) => void>();
const eventListeners = new Map<string, (event: unknown) => void>();

async function invoke(
  command: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  host.calls.push({ command, args });
  if (command === "plugin:event|listen") {
    const handler = callbacks.get(Number(args.handler));
    if (handler) eventListeners.set(String(args.event), handler);
    return 1;
  }
  if (command === "plugin:event|unlisten") {
    eventListeners.delete(String(args.event));
    return null;
  }
  switch (command) {
    case "catalog_status":
      return (
        host.statusPayload ?? {
          status: "ok",
          store: { state: "ready", schemaVersion: 1 },
          capabilities: { fileActions: false, multipleRoots: true },
          roots: [rootRow],
        }
      );
    case "scan_source":
      return {
        event: "scan.started",
        jobId: "job-1",
        sourceId: SOURCE,
        runId: "run-1",
        batchSize: 100,
        phase: "discovery",
        batch: 0,
        foldersSeen: 0,
        itemsSeen: 0,
        itemsAdded: 0,
        batchFolders: 0,
        batchItems: 0,
      };
    case "list_folders": {
      const parentId = (args.parentId as string | null) ?? null;
      const key = parentId ?? ROOT;
      const rows =
        key === ROOT
          ? folders.filter((entry) => entry.parentId === ROOT)
          : folders.filter((entry) => entry.parentId === key);
      return { folders: rows, nextCursor: null, revision: rootRow.revision };
    }
    case "list_items": {
      host.listItemsCalls.push(args);
      const folderId = String(args.folderId);
      const pages = host.itemPages?.[folderId] ?? [
        itemsByFolder[folderId] ?? [],
      ];
      const index = args.cursor
        ? Number(String(args.cursor).split(":")[1]) + 1
        : 0;
      const rows = pages[index] ?? [];
      const total = pages.reduce((sum, page) => sum + page.length, 0);
      const fallback = () => ({
        items: rows,
        nextCursor: index + 1 < pages.length ? `${folderId}:${index}` : null,
        totalItems: total,
        revision: rootRow.revision,
      });
      if (host.listItemsImpl) {
        return await host.listItemsImpl(
          args,
          host.listItemsCalls.length - 1,
          fallback,
        );
      }
      return fallback();
    }
    case "search_items": {
      host.searchCalls.push(args);
      const call = host.searchCalls.length - 1;
      if (host.searchError) throw host.searchError;
      if (host.searchImpl) return await host.searchImpl(args, call);
      return defaultSearch(args);
    }
    case "locate_catalog_item": {
      host.locateCalls.push(args);
      const call = host.locateCalls.length - 1;
      if (host.locateImpl) return await host.locateImpl(args, call);
      return defaultLocate(args);
    }
    case "read_preview":
      return new ArrayBuffer(8);
    default:
      throw {
        code: "INVALID_REQUEST",
        message: `unexpected command: ${command}`,
        retryable: false,
      };
  }
}

function searchRows(args: Record<string, unknown>): ItemSummary[] {
  const folderId = String(args.folderId);
  const scope = subtree(folderId);
  const filename = String(args.filenameText ?? "")
    .trim()
    .normalize("NFC")
    .toLowerCase();
  const pattern = args.folderPattern as string | null | undefined;
  const patternSegments = pattern
    ? pattern.normalize("NFC").toLowerCase().split("/")
    : null;
  const matchedFolderIds = new Set<string>();
  if (patternSegments) {
    for (const entry of folders) {
      const segments = entry.relativePath.split("/");
      if (
        segments.length === patternSegments.length &&
        patternSegments.every((part, index) =>
          segmentMatches(segments[index].normalize("NFC").toLowerCase(), part),
        )
      ) {
        for (const descendant of subtree(entry.id))
          matchedFolderIds.add(descendant);
      }
    }
  }
  const allowed = new Set(
    [...scope].filter((id) => !patternSegments || matchedFolderIds.has(id)),
  );
  return Object.values(itemsByFolder)
    .flat()
    .filter(
      (entry) =>
        allowed.has(entry.folderId) &&
        (!filename ||
          entry.name.normalize("NFC").toLowerCase().includes(filename)),
    )
    .sort((left, right) => {
      const nameOrder = left.name
        .normalize("NFC")
        .toLowerCase()
        .localeCompare(right.name.normalize("NFC").toLowerCase());
      return nameOrder || left.id.localeCompare(right.id);
    });
}

function trailsForPage(
  page: ItemSummary[],
): Record<string, { id: string; name: string }[]> {
  const trails: Record<string, { id: string; name: string }[]> = {};
  for (const entry of page)
    trails[entry.folderId] = defaultTrail(entry.folderId);
  return trails;
}

function defaultLocate(args: Record<string, unknown>) {
  const mode = String(args.mode);
  const folderId = String(args.folderId);
  const limit = Number(args.limit ?? 100);
  const rows =
    mode === "search"
      ? searchRows(args)
      : [...(itemsByFolder[folderId] ?? [])].sort((left, right) => {
          const nameOrder = left.name
            .normalize("NFC")
            .toLowerCase()
            .localeCompare(right.name.normalize("NFC").toLowerCase());
          return nameOrder || left.id.localeCompare(right.id);
        });
  const pageOf = (start: number, anchor: string) => {
    const end = Math.min(rows.length, start + limit);
    const page = rows.slice(start, end);
    return {
      found: true,
      items: page,
      totalItems: rows.length,
      startIndex: start,
      revision: rootRow.revision,
      previousCursor:
        start > 0 ? `locate:${folderId}:${mode}:prev:${start}:${anchor}` : null,
      nextCursor:
        end < rows.length
          ? `locate:${folderId}:${mode}:next:${end}:${anchor}`
          : null,
      folderTrails: mode === "search" ? trailsForPage(page) : {},
    };
  };
  const cursor = typeof args.cursor === "string" ? args.cursor : null;
  if (cursor) {
    const parts = cursor.split(":");
    const direction = parts[3];
    const boundary = Number(parts[4]);
    const anchor = parts[5] ?? "";
    const start =
      direction === "prev" ? Math.max(0, boundary - limit) : boundary;
    // The cursor retains anchor membership; default fixture anchors all exist.
    const exists =
      mode === "search"
        ? rows.some((entry) => entry.id === anchor)
        : rows.some((entry) => entry.id === anchor);
    if (!exists) {
      throw {
        code: "STALE_CURSOR",
        message: "This list changed. Reload it.",
        retryable: true,
      };
    }
    return pageOf(start, anchor);
  }
  const itemId = String(args.itemId ?? "");
  const index = rows.findIndex((entry) => entry.id === itemId);
  if (index < 0) {
    return {
      found: false,
      items: [],
      totalItems: rows.length,
      startIndex: 0,
      revision: rootRow.revision,
      previousCursor: null,
      nextCursor: null,
      folderTrails: {},
    };
  }
  const start = Math.floor(index / limit) * limit;
  return pageOf(start, itemId);
}

function defaultSearch(args: Record<string, unknown>): SearchItemsPayload {
  const rows = searchRows(args);
  const folderId = String(args.folderId);
  const limit = Number(args.limit ?? 100);
  const offset = args.cursor ? Number(String(args.cursor).split(":")[1]) : 0;
  const page = rows.slice(offset, offset + limit);
  const nextCursor =
    offset + limit < rows.length ? `offset:${offset + limit}` : null;
  return {
    items: page,
    nextCursor,
    ...(args.cursor ? {} : { totalMatches: rows.length }),
    folderTrails: trailsForPage(page),
    revision: rootRow.revision,
  };
}

beforeEach(() => {
  host.calls = [];
  host.searchCalls = [];
  host.locateCalls = [];
  host.listItemsCalls = [];
  host.searchImpl = undefined;
  host.locateImpl = undefined;
  host.listItemsImpl = undefined;
  host.itemPages = undefined;
  host.searchError = undefined;
  host.statusPayload = undefined;
  host.emit = undefined;
  nextCallback = 1;
  callbacks.clear();
  host.emit = (event, payload) => eventListeners.get(event)?.({ payload });
  (globalThis as Record<string, unknown>).__PIXIERGE_DOCUMENT_TOKEN__ = TOKEN;
  (globalThis as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke,
    transformCallback(callback: (event: unknown) => void) {
      const id = nextCallback++;
      callbacks.set(id, callback);
      return id;
    },
    unregisterCallback(id: number) {
      callbacks.delete(id);
    },
  };
  localStorage.clear();
});

afterEach(() => {
  delete (globalThis as Record<string, unknown>).__PIXIERGE_DOCUMENT_TOKEN__;
  delete (globalThis as Record<string, unknown>).__TAURI_INTERNALS__;
});

function renderCatalog() {
  return render(
    <MediaBrowserSession
      initialLibrary={{ folders: [], items: [] }}
      initialState="empty"
      catalog
    />,
  );
}

const sidebar = () => screen.getByRole("navigation", { name: "Folders" });
const searchBox = () =>
  screen.getByRole("searchbox", { name: "Search this folder" });
const escapeRegExp = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const openButtonName = (name: string) =>
  new RegExp(`^Open ${escapeRegExp(name)}(?: in |$)`);

async function openAlpine() {
  await waitFor(() =>
    expect(
      within(sidebar()).getByRole("button", { name: "Alpine 4" }),
    ).toBeTruthy(),
  );
  fireEvent.click(within(sidebar()).getByRole("button", { name: "Alpine 4" }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy(),
  );
}

describe("catalog scoped search", () => {
  it("MediaBrowserSession_SearchSelectedSubtreeKeepingSameNameIdsDistinct_RestoresDirectBrowseOnClear", async () => {
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(
      () =>
        expect(
          screen.getAllByRole("button", {
            name: openButtonName("mountain.jpg"),
          }),
        ).toHaveLength(1),
      { timeout: 2000 },
    );
    const call = host.searchCalls.at(-1)!;
    expect(call).toMatchObject({
      folderId: ALPINE,
      filenameText: "mountain",
      folderPattern: null,
      limit: 100,
      cursor: null,
    });
    // Same folded filename appears twice inside Alpine's subtree, distinct by ID.
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", {
        name: openButtonName("mountain-outside.jpg"),
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: openButtonName("cover.jpg") }),
    ).toBeNull();
    const resultIds = Array.from(
      screen
        .getByRole("list", { name: "Search results" })
        .querySelectorAll("[data-search-result-id]"),
    ).map((entry) => entry.getAttribute("data-search-result-id"));
    expect(resultIds).toEqual([ITEM_A.id, ITEM_C.id]);
    expect(screen.getByText(/Filename search in/)).toBeTruthy();
    expect(screen.getByText("2 matches")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("beach.jpg") }),
      ).toBeTruthy(),
    );
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy();
    const count = host.searchCalls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(host.searchCalls.length).toBe(count);
  });

  it("MediaBrowserSession_ParseQuotedFolderClause_SplitsIntoFolderPatternAndFilenameText", async () => {
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), {
      target: { value: 'folder:"Alp*" mountain' },
    });
    await waitFor(() => expect(host.searchCalls.length).toBeGreaterThan(0), {
      timeout: 2000,
    });
    expect(host.searchCalls.at(-1)).toMatchObject({
      folderId: ALPINE,
      filenameText: "mountain",
      folderPattern: "Alp*",
    });
    await waitFor(() => expect(screen.getByText("2 matches")).toBeTruthy(), {
      timeout: 2000,
    });
  });

  it("MediaBrowserSession_ChangeQueryWhileResponsePending_DiscardsOutOfOrderResponse", async () => {
    renderCatalog();
    await openAlpine();
    const first = deferred<SearchItemsPayload>();
    const second = deferred<SearchItemsPayload>();
    host.searchImpl = (_args, call) =>
      call === 0 ? first.promise : second.promise;
    const page = (
      id: string,
      name: string,
      folderId: string,
      total: number,
    ): SearchItemsPayload => ({
      items: [item(id, folderId, name)],
      nextCursor: null,
      totalMatches: total,
      folderTrails: { [folderId]: defaultTrail(folderId) },
      revision: 7,
    });
    fireEvent.change(searchBox(), { target: { value: "mount" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    fireEvent.change(searchBox(), { target: { value: "beach" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    second.resolve(
      page("0193b1a4-bdaa-75da-d7bb-c5d6e7f80915", "beach.jpg", CAFE, 1),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("beach.jpg") }),
      ).toBeTruthy(),
    );
    first.resolve(
      page("0193b1a4-6e55-7085-8266-7081a3b4c5d1", "Mountain.JPG", ALPINE, 99),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText("99 matches")).toBeNull();
    expect(screen.getByText("1 match")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeNull();
  });

  it("MediaBrowserSession_ClearPendingSearchResponse_ReturnsToDirectBrowse", async () => {
    renderCatalog();
    await openAlpine();
    const stale = deferred<SearchItemsPayload>();
    host.searchImpl = () => stale.promise;
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    const clear = within(
      screen.getByRole("search", { name: "Current folder search" }),
    ).getByRole("button", { name: "Clear search" });
    fireEvent.click(clear);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("beach.jpg") }),
      ).toBeTruthy(),
    );
    stale.resolve({
      items: [
        item("0193b1a9-0000-7000-8000-000000000001", YEAR, "stale-only.jpg"),
      ],
      nextCursor: null,
      totalMatches: 99,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      screen.queryByRole("button", { name: openButtonName("stale-only.jpg") }),
    ).toBeNull();
    expect(screen.queryByText("99 matches")).toBeNull();
    const count = host.searchCalls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(host.searchCalls.length).toBe(count);
  });

  it("MediaBrowserSession_ChangeFolderDuringSearch_RescopesActiveQueryAndDiscardsEarlierResponse", async () => {
    renderCatalog();
    await openAlpine();
    const alpineResponse = deferred<SearchItemsPayload>();
    const cafeResponse = deferred<SearchItemsPayload>();
    host.searchImpl = (_args, call) =>
      call === 0 ? alpineResponse.promise : cafeResponse.promise;
    fireEvent.change(searchBox(), { target: { value: "beach" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    expect(host.searchCalls[0].folderId).toBe(ALPINE);
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Café 2" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    expect(host.searchCalls[1].folderId).toBe(CAFE);
    cafeResponse.resolve({
      items: [ITEM_F],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [CAFE]: defaultTrail(CAFE) },
      revision: 7,
    });
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: openButtonName("Café.jpg") }),
      ).toHaveLength(1),
    );
    alpineResponse.resolve({
      items: [ITEM_B],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
      revision: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      screen.getByRole("button", { name: openButtonName("Café.jpg") }),
    ).toBeTruthy();
    expect(screen.getAllByText("1 match").length).toBeGreaterThan(0);
    expect(screen.getByTestId("search-scope").textContent).toContain("Café");
  });

  it("MediaBrowserSession_FailedFirstSearchLoad_RetriesWithoutLosingQuery", async () => {
    renderCatalog();
    await openAlpine();
    host.searchImpl = (_args, call) => {
      if (call === 0) {
        return Promise.reject({
          code: "STORE_UNAVAILABLE",
          message: "The library store cannot be opened. Try again.",
          retryable: true,
        });
      }
      return {
        items: [ITEM_A],
        nextCursor: null,
        totalMatches: 1,
        folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
        revision: 7,
      };
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole(
      "heading",
      { name: "Couldn’t search this folder" },
      { timeout: 2000 },
    );
    expect(
      screen.getByText("The library store cannot be opened. Try again."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
      ).toBeTruthy(),
    );
    expect(host.searchCalls).toHaveLength(2);
    expect(host.searchCalls[1].filenameText).toBe("mountain");
    expect(
      screen.queryByRole("heading", { name: "Couldn’t search this folder" }),
    ).toBeNull();
  });

  it("MediaBrowserSession_NextPageLoadFails_KeepsValidResultsAndRetriesSameCursorWithoutDuplicates", async () => {
    renderCatalog();
    await openAlpine();
    const pageOne: SearchItemsPayload = {
      items: [ITEM_A, ITEM_C],
      nextCursor: "cursor-1",
      totalMatches: 3,
      folderTrails: {
        [ALPINE]: defaultTrail(ALPINE),
        [YEAR]: defaultTrail(YEAR),
      },
      revision: 7,
    };
    const pageTwo: SearchItemsPayload = {
      items: [ITEM_D],
      nextCursor: null,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    };
    const deferredPage = deferred<SearchItemsPayload>();
    host.searchImpl = (_args, call) => {
      if (call === 0) return pageOne;
      if (call === 1) return deferredPage.promise;
      return pageTwo;
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    expect(host.searchCalls[1].cursor).toBe("cursor-1");
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeTruthy();
    expect(screen.getByText("Loading more…")).toBeTruthy();
    deferredPage.reject({
      code: "STORE_UNAVAILABLE",
      message: "The library store cannot be opened. Try again.",
      retryable: true,
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The library store cannot be opened.");
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(3), {
      timeout: 2000,
    });
    expect(host.searchCalls[2].cursor).toBe("cursor-1");
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("snow.png") }),
      ).toBeTruthy(),
    );
    const list = screen.getByRole("list", { name: "Search results" });
    const ids = Array.from(
      list.querySelectorAll("[data-search-result-id]"),
    ).map((entry) => entry.getAttribute("data-search-result-id"));
    expect(ids).toEqual([ITEM_A.id, ITEM_C.id, ITEM_D.id]);
    expect(new Set(ids).size).toBe(3);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("MediaBrowserSession_SelectCurrentFolderWithPendingSearch_KeepsPendingSearchLoad", async () => {
    renderCatalog();
    await openAlpine();
    const pending = deferred<SearchItemsPayload>();
    host.searchImpl = () => pending.promise;
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Alpine 4" }),
    );
    await waitFor(() =>
      expect(host.listItemsCalls.some((call) => call.folderId === ALPINE)).toBe(
        true,
      ),
    );
    pending.resolve({
      items: [ITEM_A],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
      revision: 7,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
      ).toBeTruthy(),
    );
    expect(screen.getByText("1 match")).toBeTruthy();
  });

  it("MediaBrowserSession_OpenOtherFolderFailsWithPendingSearch_KeepsPendingSearchLoad", async () => {
    renderCatalog();
    await openAlpine();
    const pending = deferred<SearchItemsPayload>();
    host.searchImpl = () => pending.promise;
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    host.listItemsImpl = (args, _call, fallback) => {
      if (args.folderId === CAFE) {
        return Promise.reject({
          code: "STORE_UNAVAILABLE",
          message: "The library store cannot be opened. Try again.",
          retryable: true,
        });
      }
      return fallback();
    };
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Café 2" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The library store cannot be opened.");
    pending.resolve({
      items: [ITEM_A],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
      revision: 7,
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId("search-scope").textContent).toContain("Alpine");
  });

  it("MediaBrowserSession_ScopeChangeQueryRejected_DoesNotRestoreOldSubtreeSnapshot", async () => {
    renderCatalog();
    await openAlpine();
    const cafePending = deferred<SearchItemsPayload>();
    host.searchImpl = (_args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_A],
          nextCursor: null,
          totalMatches: 1,
          folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      if (call === 1) return cafePending.promise;
      return Promise.reject({
        code: "INVALID_REQUEST",
        message: "The request is invalid.",
        retryable: false,
      });
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Café 2" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    expect(host.searchCalls[1].folderId).toBe(CAFE);
    fireEvent.change(searchBox(), {
      target: { value: 'folder:"/bad" mountain' },
    });
    await waitFor(() => expect(host.searchCalls.length).toBe(3), {
      timeout: 2000,
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request is invalid.");
    expect(
      screen.queryByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeNull();
    cafePending.resolve({
      items: [],
      nextCursor: null,
      totalMatches: 0,
      folderTrails: {},
      revision: 7,
    });
  });

  it("MediaBrowserSession_QueryChangesWhileContinuationPending_IgnoresDeferredContinuation", async () => {
    renderCatalog();
    await openAlpine();
    const continuation = deferred<SearchItemsPayload>();
    host.searchImpl = (args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_A],
          nextCursor: "cursor-old",
          totalMatches: 2,
          folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      if (args.cursor === "cursor-old") return continuation.promise;
      return {
        items: [ITEM_B],
        nextCursor: null,
        totalMatches: 1,
        folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
        revision: 7,
      } satisfies SearchItemsPayload;
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("Mountain.JPG") },
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    expect(host.searchCalls[1].cursor).toBe("cursor-old");
    fireEvent.change(searchBox(), { target: { value: "beach" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(3), {
      timeout: 2000,
    });
    await screen.findByRole(
      "button",
      { name: openButtonName("beach.jpg") },
      { timeout: 2000 },
    );
    continuation.resolve({
      items: [ITEM_C],
      nextCursor: null,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      screen.getByRole("button", { name: openButtonName("beach.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect(screen.getByTestId("search-scope").textContent).toContain("Alpine");
  });

  it("MediaBrowserSession_FolderScopeChangesWhileContinuationPending_IgnoresDeferredContinuation", async () => {
    renderCatalog();
    await openAlpine();
    const continuation = deferred<SearchItemsPayload>();
    host.searchImpl = (args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_A],
          nextCursor: "cursor-old",
          totalMatches: 2,
          folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      if (args.cursor === "cursor-old") return continuation.promise;
      return {
        items: [ITEM_F],
        nextCursor: null,
        totalMatches: 1,
        folderTrails: { [CAFE]: defaultTrail(CAFE) },
        revision: 7,
      } satisfies SearchItemsPayload;
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("Mountain.JPG") },
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Café 2" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(3), {
      timeout: 2000,
    });
    await screen.findByRole(
      "button",
      { name: openButtonName("Café.jpg") },
      { timeout: 2000 },
    );
    continuation.resolve({
      items: [ITEM_C],
      nextCursor: null,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      screen.getByRole("button", { name: openButtonName("Café.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect(screen.getByTestId("search-scope").textContent).toContain("Café");
  });

  it("MediaBrowserSession_StaleCursorOnLoadMore_ReloadsFirstPageAtCurrentRevision", async () => {
    renderCatalog();
    await openAlpine();
    const fresh: SearchItemsPayload = {
      items: [ITEM_D],
      nextCursor: "cursor-new",
      totalMatches: 3,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 8,
    };
    host.searchImpl = (_args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_A, ITEM_C],
          nextCursor: "cursor-old",
          totalMatches: 2,
          folderTrails: {
            [ALPINE]: defaultTrail(ALPINE),
            [YEAR]: defaultTrail(YEAR),
          },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      if (call === 1) {
        return Promise.reject({
          code: "STALE_CURSOR",
          message: "This list changed. Reload it.",
          retryable: true,
        });
      }
      return fresh;
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() => expect(host.searchCalls.length).toBe(1), {
      timeout: 2000,
    });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(host.searchCalls.length).toBe(3), {
      timeout: 2000,
    });
    expect(host.searchCalls[1].cursor).toBe("cursor-old");
    expect(host.searchCalls[2].cursor).toBeNull();
    expect(host.searchCalls[2].folderId).toBe(ALPINE);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("snow.png") }),
      ).toBeTruthy(),
    );
    expect(
      screen.queryByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeNull();
    expect(screen.getByText("3 matches")).toBeTruthy();
    expect(screen.getByTestId("search-announcement").textContent).toContain(
      "Library changed. Results refreshed.",
    );
    const count = host.searchCalls.length;
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(host.searchCalls.length).toBe(count);
  });

  it("MediaBrowserSession_SearchStatusSelectionAndNoMatch_AnnouncesDisablesSearchInputAndDistinguishesEmptyResults", async () => {
    renderCatalog();
    await openAlpine();
    const response = deferred<SearchItemsPayload>();
    host.searchImpl = () => response.promise;
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(
      () =>
        expect(screen.getByTestId("search-announcement").textContent).toContain(
          "Searching filenames in Alpine and its subfolders.",
        ),
      { timeout: 2000 },
    );
    response.resolve({
      items: [ITEM_A],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
      revision: 7,
    });
    await waitFor(() =>
      expect(screen.getByTestId("search-announcement").textContent).toContain(
        "1 match for mountain in Alpine and its subfolders.",
      ),
    );
    expect(searchBox().getAttribute("aria-label")).toBe("Search this folder");
    const select = screen.getAllByRole("button", { name: "Select" })[0];
    fireEvent.click(select);
    expect((searchBox() as HTMLInputElement).disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole("main"), { key: "Escape" });
    await waitFor(() =>
      expect((searchBox() as HTMLInputElement).disabled).toBe(false),
    );

    host.searchImpl = (_args, call) => {
      if (call === 1) {
        return {
          items: [],
          nextCursor: null,
          totalMatches: 0,
          folderTrails: {},
          revision: 7,
        };
      }
      return defaultSearch(_args);
    };
    fireEvent.change(searchBox(), { target: { value: "no-match" } });
    await screen.findByRole(
      "heading",
      { name: "No matching images" },
      { timeout: 2000 },
    );
    expect(
      screen.getByText(/No filenames in Alpine or its subfolders match/),
    ).toBeTruthy();
    await waitFor(() =>
      expect(screen.getByTestId("search-announcement").textContent).toContain(
        "0 matches for no-match in Alpine and its subfolders.",
      ),
    );
    fireEvent.click(
      within(screen.getByRole("main")).getByRole("button", {
        name: "Clear search",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
      ).toBeTruthy(),
    );
  });

  it("MediaBrowserSession_InvalidRequestQueryError_KeepsCurrentValidResults", async () => {
    renderCatalog();
    await openAlpine();
    host.searchImpl = (_args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_A],
          nextCursor: null,
          totalMatches: 1,
          folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      return Promise.reject({
        code: "INVALID_REQUEST",
        message: "The request is invalid.",
        retryable: false,
      });
    };
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
      ).toBeTruthy(),
    );
    fireEvent.change(searchBox(), {
      target: { value: 'folder:"/bad" mountain' },
    });
    await waitFor(() => expect(host.searchCalls.length).toBe(2), {
      timeout: 2000,
    });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request is invalid.");
    expect(
      screen.getByRole("button", { name: openButtonName("Mountain.JPG") }),
    ).toBeTruthy();
  });
});

describe("result breadcrumbs, reveal and back to search", () => {
  it("MediaBrowserSession_DuplicateResultButtons_DistinguishesByFolderPathForAssistiveTechnology", async () => {
    const alpineCopy = item(
      "0193b1a4-aaaa-7aaa-8aaa-aaaaaaaaaaa1",
      ALPINE,
      "Shared Photo.jpg",
    );
    const yearCopy = item(
      "0193b1a4-bbbb-7bbb-8bbb-bbbbbbbbbbb2",
      YEAR,
      "Shared Photo.jpg",
    );
    host.searchImpl = () => ({
      items: [alpineCopy, yearCopy],
      nextCursor: null,
      totalMatches: 2,
      folderTrails: {
        [ALPINE]: defaultTrail(ALPINE),
        [YEAR]: defaultTrail(YEAR),
      },
      revision: 7,
    });
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "shared" } });
    await waitFor(
      () =>
        expect(
          screen.getAllByRole("button", { name: /^Open Shared Photo\.jpg/ }),
        ).toHaveLength(2),
      { timeout: 2000 },
    );
    expect(
      screen.getByRole("button", {
        name: "Open Shared Photo.jpg in Pictures / Alpine",
      }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "Open Shared Photo.jpg in Pictures / Alpine / 2024",
      }),
    ).toBeTruthy();
  });

  it("ResultBreadcrumbs_WideResultTrail_CollapsesBehindKeyboardAccessibleOverflow", async () => {
    const segments = [
      { id: "root", name: "Pictures and long library root name" },
      { id: "one", name: "Expedition originals north face" },
      { id: "two", name: "Second very long folder segment" },
      { id: "three", name: "Third very long folder segment" },
      { id: "four", name: "Fourth very long folder segment" },
      { id: "five", name: "Destination folder with a long name" },
    ];
    const onSelect = vi.fn();
    render(
      <ResultBreadcrumbs
        segments={segments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const nav = screen.getByRole("navigation", {
      name: "Folder path for photo.jpg",
    });
    const more = await within(nav).findByRole("button", {
      name: /Show \d+ hidden folders/,
    });
    expect(
      within(nav).getByRole("button", { name: segments[5].name }),
    ).toBeTruthy();
    fireEvent.click(more);
    const dialog = screen.getByRole("dialog", { name: "Hidden folders" });
    const hiddenButtons = within(dialog).getAllByRole("button");
    expect(hiddenButtons.length).toBeGreaterThan(0);
    expect(document.activeElement).toBe(hiddenButtons[0]);
    fireEvent.keyDown(nav, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Hidden folders" })).toBeNull();
    expect(document.activeElement).toBe(more);

    fireEvent.click(more);
    const hidden = within(
      screen.getByRole("dialog", { name: "Hidden folders" }),
    ).getAllByRole("button")[0];
    fireEvent.click(hidden);
    expect(onSelect).toHaveBeenCalledWith(
      expect.stringMatching(/^(root|one|two)$/),
      false,
    );
    fireEvent.click(
      within(nav).getByRole("button", { name: segments[5].name }),
    );
    expect(onSelect).toHaveBeenLastCalledWith("five", true);
  });

  it("MediaBrowserSession_OpenDestinationFromSearchResult_LocatesWithBoundedExactIdWindowAndNeverSelects", async () => {
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const resultCard = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(resultCard).getByRole("button", { name: "Later" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Later" })).toBeTruthy(),
    );
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("aria-label")).toBe(
          "Open late-target.jpg",
        ),
      { timeout: 2000 },
    );
    expect((searchBox() as HTMLInputElement).value).toBe("");
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: LATER,
      mode: "browse",
      itemId: ITEM_LATE.id,
      filenameText: null,
      folderPattern: null,
      limit: 100,
      cursor: null,
    });
    expect(host.listItemsCalls.some((call) => call.folderId === LATER)).toBe(
      false,
    );
    expect(host.searchCalls).toHaveLength(1);
    const focused = document.activeElement as HTMLButtonElement;
    expect(focused.getAttribute("data-item-id")).toBe(ITEM_LATE.id);
    expect(focused.getAttribute("aria-pressed")).toBeNull();
    expect(screen.getByRole("button", { name: /Back to search/ })).toBeTruthy();
  });

  it("MediaBrowserSession_RevealPhotoPastBrowseBudget_KeepsAdjacentWindowsAccessible", async () => {
    const earlier = item(
      "0193b1a4-1111-7111-8111-111111111111",
      LATER,
      "earlier.jpg",
    );
    const later = item(
      "0193b1a4-2222-7222-8222-222222222222",
      LATER,
      "later.jpg",
    );
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode !== "browse") return defaultLocate(args);
      if (args.cursor === "anchor-prev") {
        return {
          found: true,
          items: [earlier],
          totalItems: 1205,
          startIndex: 900,
          revision: 7,
          previousCursor: "earlier-prev",
          nextCursor: "back-to-anchor",
          folderTrails: {},
        };
      }
      if (args.cursor === "back-to-anchor") {
        return {
          found: true,
          items: [ITEM_LATE],
          totalItems: 1205,
          startIndex: 1000,
          revision: 7,
          previousCursor: "anchor-prev",
          nextCursor: "anchor-next",
          folderTrails: {},
        };
      }
      if (args.cursor === "anchor-next") {
        return {
          found: true,
          items: [later],
          totalItems: 1205,
          startIndex: 1100,
          revision: 7,
          previousCursor: "back-to-anchor",
          nextCursor: null,
          folderTrails: {},
        };
      }
      return {
        found: true,
        items: [ITEM_LATE],
        totalItems: 1205,
        startIndex: 1000,
        revision: 7,
        previousCursor: "anchor-prev",
        nextCursor: "anchor-next",
        folderTrails: {},
      };
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    expect(host.locateCalls).toHaveLength(1);
    expect(host.locateCalls[0]).toMatchObject({
      folderId: LATER,
      mode: "browse",
      itemId: ITEM_LATE.id,
      limit: 100,
    });
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(0);
    expect(
      screen.getByText("Showing 1 of 1,205 images in this folder."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("earlier.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: LATER,
      mode: "browse",
      cursor: "anchor-prev",
      itemId: null,
      limit: 100,
    });
    expect(
      screen.queryByRole("button", { name: openButtonName("late-target.jpg") }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      cursor: "back-to-anchor",
      itemId: null,
      limit: 100,
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("later.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      cursor: "anchor-next",
      itemId: null,
      limit: 100,
    });
  });

  it("MediaBrowserSession_ExactItemNoLongerInFolder_KeepsFolderWithFeedbackWithoutNameSubstitution", async () => {
    const sameNameDifferentId = item(
      "0193b1a4-2222-7222-8222-222222222222",
      LATER,
      "late-target.jpg",
    );
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = () => ({
      found: false,
      items: [],
      totalItems: 1,
      startIndex: 0,
      revision: 9,
      previousCursor: null,
      nextCursor: null,
      folderTrails: {},
    });
    host.listItemsImpl = (args, _call, fallback) => {
      if (args.folderId === LATER) {
        return {
          items: [sameNameDifferentId],
          nextCursor: null,
          totalItems: 1,
          revision: 9,
        };
      }
      return fallback();
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "That photo is no longer in this folder.",
    );
    expect(screen.getByRole("heading", { name: "Later" })).toBeTruthy();
    const shown = screen.getByRole("button", {
      name: openButtonName("late-target.jpg"),
    });
    expect(shown.getAttribute("data-item-id")).toBe(sameNameDifferentId.id);
    expect(document.activeElement?.getAttribute("data-item-id")).not.toBe(
      ITEM_LATE.id,
    );
    expect(host.locateCalls).toEqual([
      expect.objectContaining({
        folderId: LATER,
        mode: "browse",
        itemId: ITEM_LATE.id,
        limit: 100,
      }),
    ]);
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Back to search/ })).toBeTruthy();
  });

  it("MediaBrowserSession_LocateFailure_OffersRetryAndRetriesExactItemQuery", async () => {
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    let attempts = 0;
    host.locateImpl = (args) => {
      attempts += 1;
      if (attempts === 1) {
        return Promise.reject({
          code: "STORE_UNAVAILABLE",
          message: "The library store cannot be opened. Try again.",
          retryable: true,
        });
      }
      return defaultLocate(args);
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The library store cannot be opened.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    expect(attempts).toBe(2);
    expect(host.locateCalls).toHaveLength(2);
    expect(host.locateCalls.every((call) => call.itemId === ITEM_LATE.id)).toBe(
      true,
    );
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(0);
  });

  it("MediaBrowserSession_SelectAnotherFolderWithPendingLocate_CancelsPendingLocate", async () => {
    const held = deferred<Record<string, unknown>>();
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode === "browse" && args.folderId === LATER)
        return held.promise;
      return defaultLocate(args);
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(() => expect(host.locateCalls.length).toBe(1), {
      timeout: 2000,
    });
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Café 2" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Café" })).toBeTruthy(),
    );
    held.resolve({
      found: true,
      items: [ITEM_LATE],
      totalItems: 2,
      startIndex: 1,
      revision: 7,
      previousCursor: null,
      nextCursor: null,
      folderTrails: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      screen.queryByRole("button", { name: openButtonName("late-target.jpg") }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: openButtonName("Café.jpg") }),
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("MediaBrowserSession_OpenAncestorBreadcrumb_OpensAsOrdinaryBrowsing", async () => {
    host.searchImpl = () => ({
      items: [ITEM_C],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("mountain.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Alpine" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Alpine" })).toBeTruthy(),
    );
    expect((searchBox() as HTMLInputElement).value).toBe("");
    expect(
      screen.getByRole("button", { name: openButtonName("beach.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: /Back to search/ })).toBeTruthy();
  });

  it("MediaBrowserSession_ReturnToSearchAfterRevisionChange_RestoresWildcardQueryAndFocusesSameResult", async () => {
    const query = 'folder:"Alp*" mountain';
    host.searchImpl = () => ({
      items: [ITEM_C],
      nextCursor: null,
      totalMatches: 2,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode === "browse") return defaultLocate(args);
      return {
        found: true,
        items: [ITEM_C],
        totalItems: 2,
        startIndex: 1,
        revision: 8,
        previousCursor: "search-prev",
        nextCursor: null,
        folderTrails: { [YEAR]: defaultTrail(YEAR) },
      };
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: query } });
    await screen.findByRole(
      "button",
      { name: openButtonName("mountain.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "2024" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_C.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_C.id),
      { timeout: 3000 },
    );
    expect((searchBox() as HTMLInputElement).value).toBe(query);
    const restoreLocate = host.locateCalls.at(-1)!;
    expect(restoreLocate).toMatchObject({
      folderId: ALPINE,
      mode: "search",
      filenameText: "mountain",
      folderPattern: "Alp*",
      itemId: ITEM_C.id,
      limit: 100,
      cursor: null,
    });
    expect(host.searchCalls).toHaveLength(1);
    expect(screen.getByText("2 matches")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load earlier" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
  });

  it("MediaBrowserSession_OpenRetainedResultDuringNewDraft_SavesAppliedQuery", async () => {
    host.searchImpl = () =>
      ({
        items: [ITEM_A],
        nextCursor: null,
        totalMatches: 1,
        folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
        revision: 7,
      }) satisfies SearchItemsPayload;
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    fireEvent.change(searchBox(), { target: { value: "beach" } });
    const card = screen
      .getByRole("button", { name: openButtonName("Mountain.JPG") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Alpine" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_A.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(() =>
      expect((searchBox() as HTMLInputElement).value).toBe("mountain"),
    );
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_A.id),
      { timeout: 3000 },
    );
    expect(host.searchCalls.some((call) => call.filenameText === "beach")).toBe(
      false,
    );
    expect(host.searchCalls).toHaveLength(1);
  });

  it("MediaBrowserSession_ReopenOriginalScopeFails_KeepsBackToSearchAvailable", async () => {
    host.searchImpl = () => ({
      items: [ITEM_C],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("mountain.jpg") });
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "2024" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_C.id,
        ),
      { timeout: 2000 },
    );
    let failAlpine = true;
    host.listItemsImpl = (args, _call, fallback) => {
      if (failAlpine && args.folderId === ALPINE) {
        return Promise.reject({
          code: "STORE_UNAVAILABLE",
          message: "The library store cannot be opened. Try again.",
          retryable: true,
        });
      }
      return fallback();
    };
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain(
        "The library store cannot be opened.",
      ),
    );
    const back = screen.getByRole("button", { name: /Back to search/ });
    expect(back).toBeTruthy();
    expect((searchBox() as HTMLInputElement).value).toBe("");
    expect(
      screen.getByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeTruthy();
    failAlpine = false;
    fireEvent.click(back);
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_C.id),
      { timeout: 3000 },
    );
    expect((searchBox() as HTMLInputElement).value).toBe("mountain");
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
  });

  it("MediaBrowserSession_ReturnToSearchFromLocatedResult_RestoresWithOneLocateWindowAndNavigatesAdjacentWindows", async () => {
    const earlierResult = item(
      "0193b1a4-1111-7111-8111-111111111111",
      LATER,
      "shared-10999.jpg",
    );
    const laterResult = item(
      "0193b1a4-2222-7222-8222-222222222222",
      LATER,
      "shared-11101.jpg",
    );
    const restoreWindow = deferred<Record<string, unknown>>();
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode === "browse") return defaultLocate(args);
      if (args.cursor === "search-prev") {
        return {
          found: true,
          items: [earlierResult],
          totalItems: 12004,
          startIndex: 10900,
          revision: 8,
          previousCursor: "search-prev-2",
          nextCursor: "search-back",
          folderTrails: { [LATER]: defaultTrail(LATER) },
        };
      }
      if (args.cursor === "search-back") {
        return {
          found: true,
          items: [ITEM_LATE],
          totalItems: 12004,
          startIndex: 11000,
          revision: 8,
          previousCursor: "search-prev",
          nextCursor: "search-next",
          folderTrails: { [LATER]: defaultTrail(LATER) },
        };
      }
      if (args.cursor === "search-next") {
        return {
          found: true,
          items: [laterResult],
          totalItems: 12004,
          startIndex: 11100,
          revision: 8,
          previousCursor: "search-back",
          nextCursor: "search-next-2",
          folderTrails: { [LATER]: defaultTrail(LATER) },
        };
      }
      if (args.cursor === null || args.cursor === undefined) {
        if (args.mode === "search") {
          return restoreWindow.promise;
        }
        return {
          found: true,
          items: [ITEM_LATE],
          totalItems: 12004,
          startIndex: 11000,
          revision: 8,
          previousCursor: "search-prev",
          nextCursor: "search-next",
          folderTrails: { [LATER]: defaultTrail(LATER) },
        };
      }
      return defaultLocate(args);
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "Shared" } });
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(() =>
      expect(host.locateCalls.some((call) => call.mode === "search")).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Restoring search results" }),
      ).toBeTruthy(),
    );
    expect(document.querySelectorAll("[data-search-result-id]").length).toBe(0);
    expect(host.searchCalls).toHaveLength(1);
    const restoreCall = host.locateCalls.at(-1)!;
    expect(restoreCall).toMatchObject({
      folderId: ALPINE,
      mode: "search",
      filenameText: "Shared",
      folderPattern: null,
      itemId: ITEM_LATE.id,
      limit: 100,
      cursor: null,
    });
    restoreWindow.resolve({
      found: true,
      items: [ITEM_LATE],
      totalItems: 12004,
      startIndex: 11000,
      revision: 8,
      previousCursor: "search-prev",
      nextCursor: "search-next",
      folderTrails: { [LATER]: defaultTrail(LATER) },
    });
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_LATE.id),
      { timeout: 3000 },
    );
    expect(host.searchCalls).toHaveLength(1);
    expect(screen.getByText("12,004 matches")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("shared-10999.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: ALPINE,
      mode: "search",
      filenameText: "Shared",
      folderPattern: null,
      itemId: null,
      cursor: "search-prev",
      limit: 100,
    });
    expect(
      screen.queryByRole("button", { name: openButtonName("late-target.jpg") }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("late-target.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: ALPINE,
      mode: "search",
      filenameText: "Shared",
      folderPattern: null,
      itemId: null,
      cursor: "search-back",
      limit: 100,
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("shared-11101.jpg") },
      { timeout: 2000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      cursor: "search-next",
      itemId: null,
      limit: 100,
    });
    expect(host.searchCalls).toHaveLength(1);
  });

  it("MediaBrowserSession_LocateReportsResultNoLongerBelongs_ReloadsRefreshedFirstPage", async () => {
    host.searchImpl = (_args, call) => {
      if (call === 0) {
        return {
          items: [ITEM_C],
          nextCursor: null,
          totalMatches: 1,
          folderTrails: { [YEAR]: defaultTrail(YEAR) },
          revision: 7,
        } satisfies SearchItemsPayload;
      }
      return {
        items: [ITEM_A],
        nextCursor: null,
        totalMatches: 1,
        folderTrails: { [ALPINE]: defaultTrail(ALPINE) },
        revision: 9,
      } satisfies SearchItemsPayload;
    };
    host.locateImpl = (args) => {
      if (args.mode === "browse") return defaultLocate(args);
      return {
        found: false,
        items: [],
        totalItems: 1,
        startIndex: 0,
        revision: 9,
        previousCursor: null,
        nextCursor: null,
        folderTrails: {},
      };
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("mountain.jpg") });
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "2024" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_C.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(() => expect(document.activeElement).toBe(searchBox()), {
      timeout: 2000,
    });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect((searchBox() as HTMLInputElement).value).toBe("mountain");
    await waitFor(() =>
      expect(screen.getByTestId("search-announcement").textContent).toContain(
        "This photo is no longer in the search results.",
      ),
    );
    expect(screen.getAllByText("1 match").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
    expect(host.searchCalls).toHaveLength(2);
    expect(host.searchCalls[1]).toMatchObject({
      folderId: ALPINE,
      filenameText: "mountain",
      folderPattern: null,
      limit: 100,
      cursor: null,
    });
    expect(host.locateCalls.at(-1)).toMatchObject({
      mode: "search",
      itemId: ITEM_C.id,
    });
  });

  it("MediaBrowserSession_StaleAdjacentCursorInSearchMode_RelocatesSurvivingLateSearchAnchor", async () => {
    const earlier = item(
      "0193b1a4-1111-7111-8111-111111111111",
      YEAR,
      "earlier-result.jpg",
    );
    host.searchImpl = () => ({
      items: [ITEM_C],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [YEAR]: defaultTrail(YEAR) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode === "browse") return defaultLocate(args);
      if (args.cursor === "old-next") {
        return Promise.reject({
          code: "STALE_CURSOR",
          message: "This list changed. Reload it.",
          retryable: true,
        });
      }
      if (args.cursor === "new-previous") {
        return {
          found: true,
          items: [earlier],
          totalItems: 12004,
          startIndex: 10900,
          revision: 9,
          previousCursor: "newer-previous",
          nextCursor: "back-to-anchor",
          folderTrails: { [YEAR]: defaultTrail(YEAR) },
        };
      }
      if (args.cursor === "back-to-anchor") {
        return {
          found: true,
          items: [ITEM_C],
          totalItems: 12004,
          startIndex: 11000,
          revision: 9,
          previousCursor: "new-previous",
          nextCursor: "new-next",
          folderTrails: { [YEAR]: defaultTrail(YEAR) },
        };
      }
      const itemCalls = host.locateCalls.filter(
        (call) => call.mode === "search" && call.itemId === ITEM_C.id,
      ).length;
      return itemCalls === 1
        ? {
            found: true,
            items: [ITEM_C],
            totalItems: 12004,
            startIndex: 11000,
            revision: 7,
            previousCursor: "old-previous",
            nextCursor: "old-next",
            folderTrails: { [YEAR]: defaultTrail(YEAR) },
          }
        : {
            found: true,
            items: [ITEM_C],
            totalItems: 12004,
            startIndex: 11000,
            revision: 9,
            previousCursor: "new-previous",
            nextCursor: "new-next",
            folderTrails: { [YEAR]: defaultTrail(YEAR) },
          };
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("mountain.jpg") });
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "2024" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_C.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_C.id),
      { timeout: 3000 },
    );
    expect(screen.getByText("12,004 matches")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(
      () =>
        expect(
          host.locateCalls.filter(
            (call) => call.mode === "search" && call.itemId === ITEM_C.id,
          ).length,
        ).toBe(2),
      { timeout: 3000 },
    );
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_C.id),
      { timeout: 3000 },
    );
    const recovery = host.locateCalls.at(-1)!;
    expect(recovery).toMatchObject({
      folderId: ALPINE,
      mode: "search",
      filenameText: "mountain",
      folderPattern: null,
      itemId: ITEM_C.id,
      cursor: null,
      limit: 100,
    });
    expect(screen.getByText("12,004 matches")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load earlier" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("earlier-result.jpg") },
      { timeout: 3000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      mode: "search",
      cursor: "new-previous",
      itemId: null,
      limit: 100,
    });
    expect(
      host.locateCalls.some((call) => call.cursor === "old-previous"),
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("mountain.jpg") },
      { timeout: 3000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      cursor: "back-to-anchor",
      itemId: null,
    });
    expect(host.searchCalls).toHaveLength(1);
  });

  it("MediaBrowserSession_StaleSearchAnchorGone_FallsBackToRefreshedFirstPageWithMissingFeedback", async () => {
    let searchCall = 0;
    host.searchImpl = () => {
      searchCall += 1;
      return {
        items: searchCall === 1 ? [ITEM_C] : [ITEM_A],
        nextCursor: null,
        totalMatches: searchCall === 1 ? 12004 : 12003,
        folderTrails: {
          [searchCall === 1 ? YEAR : ALPINE]: defaultTrail(
            searchCall === 1 ? YEAR : ALPINE,
          ),
        },
        revision: searchCall === 1 ? 7 : 9,
      } satisfies SearchItemsPayload;
    };
    host.locateImpl = (args) => {
      if (args.mode === "browse") return defaultLocate(args);
      if (args.cursor === "stale-next") {
        return Promise.reject({
          code: "STALE_CURSOR",
          message: "This list changed. Reload it.",
          retryable: true,
        });
      }
      if (args.itemId === ITEM_C.id) {
        const itemCalls = host.locateCalls.filter(
          (call) => call.mode === "search" && call.itemId === ITEM_C.id,
        ).length;
        if (itemCalls === 1) {
          return {
            found: true,
            items: [ITEM_C],
            totalItems: 12004,
            startIndex: 11000,
            revision: 7,
            previousCursor: null,
            nextCursor: "stale-next",
            folderTrails: { [YEAR]: defaultTrail(YEAR) },
          };
        }
        return {
          found: false,
          items: [],
          totalItems: 12003,
          startIndex: 11000,
          revision: 9,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        };
      }
      return defaultLocate(args);
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "mountain" } });
    await screen.findByRole("button", { name: openButtonName("mountain.jpg") });
    const card = screen
      .getByRole("button", { name: openButtonName("mountain.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "2024" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_C.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: /Back to search/ }));
    await waitFor(
      () =>
        expect(
          document.activeElement
            ?.closest("[data-search-result-id]")
            ?.getAttribute("data-search-result-id"),
        ).toBe(ITEM_C.id),
      { timeout: 3000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => expect(document.activeElement).toBe(searchBox()), {
      timeout: 3000,
    });
    await screen.findByRole("button", { name: openButtonName("Mountain.JPG") });
    expect(
      screen.queryByRole("button", { name: openButtonName("mountain.jpg") }),
    ).toBeNull();
    expect(screen.getByTestId("search-announcement").textContent).toContain(
      "This photo is no longer in the search results.",
    );
    expect(screen.getAllByText("12,003 matches").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
    expect(host.searchCalls).toHaveLength(2);
    expect(
      host.locateCalls.filter(
        (call) => call.mode === "search" && call.itemId === ITEM_C.id,
      ),
    ).toHaveLength(2);
  });

  it("MediaBrowserSession_StaleAdjacentCursorInBrowseMode_RelocatesSurvivingLateBrowseAnchor", async () => {
    const later = item(
      "0193b1a4-2222-7222-8222-222222222222",
      LATER,
      "later.jpg",
    );
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode !== "browse") return defaultLocate(args);
      if (args.cursor === "old-previous") {
        return Promise.reject({
          code: "STALE_CURSOR",
          message: "This list changed. Reload it.",
          retryable: true,
        });
      }
      if (args.cursor === "new-next") {
        return {
          found: true,
          items: [later],
          totalItems: 67004,
          startIndex: 55100,
          revision: 9,
          previousCursor: "back-to-anchor",
          nextCursor: null,
          folderTrails: {},
        };
      }
      const itemCalls = host.locateCalls.filter(
        (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
      ).length;
      return itemCalls === 1
        ? {
            found: true,
            items: [ITEM_LATE],
            totalItems: 67004,
            startIndex: 55000,
            revision: 7,
            previousCursor: "old-previous",
            nextCursor: "old-next",
            folderTrails: {},
          }
        : {
            found: true,
            items: [ITEM_LATE],
            totalItems: 67004,
            startIndex: 55000,
            revision: 9,
            previousCursor: "new-previous",
            nextCursor: "new-next",
            folderTrails: {},
          };
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole("button", {
      name: openButtonName("late-target.jpg"),
    });
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier" }));
    await waitFor(
      () =>
        expect(
          host.locateCalls.filter(
            (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
          ).length,
        ).toBe(2),
      { timeout: 3000 },
    );
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 3000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: LATER,
      mode: "browse",
      itemId: ITEM_LATE.id,
      cursor: null,
      limit: 100,
    });
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("later.jpg") },
      { timeout: 3000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: LATER,
      mode: "browse",
      cursor: "new-next",
      itemId: null,
      limit: 100,
    });
    expect(host.locateCalls.some((call) => call.cursor === "old-next")).toBe(
      false,
    );
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(0);
  });

  it("MediaBrowserSession_StaleBrowseAnchorGone_FallsBackToRefreshedBrowseFirstPageWithMissingFeedback", async () => {
    const early = item(
      "0193b1a4-3333-7333-8333-333333333333",
      LATER,
      "early.jpg",
    );
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode !== "browse") return defaultLocate(args);
      if (args.cursor === "old-previous") {
        return Promise.reject({
          code: "STALE_CURSOR",
          message: "This list changed. Reload it.",
          retryable: true,
        });
      }
      if (args.itemId === ITEM_LATE.id) {
        const itemCalls = host.locateCalls.filter(
          (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
        ).length;
        if (itemCalls === 1) {
          return {
            found: true,
            items: [ITEM_LATE],
            totalItems: 67004,
            startIndex: 55000,
            revision: 7,
            previousCursor: "old-previous",
            nextCursor: "old-next",
            folderTrails: {},
          };
        }
        return {
          found: false,
          items: [],
          totalItems: 1,
          startIndex: 0,
          revision: 9,
          previousCursor: null,
          nextCursor: null,
          folderTrails: {},
        };
      }
      return defaultLocate(args);
    };
    host.listItemsImpl = (args, _call, fallback) => {
      if (args.folderId === LATER) {
        return {
          items: [early],
          nextCursor: null,
          totalItems: 1,
          revision: 9,
        };
      }
      return fallback();
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole("button", {
      name: openButtonName("late-target.jpg"),
    });
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load earlier" }));
    const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
    expect(alert.textContent).toContain(
      "That photo is no longer in this folder.",
    );
    expect(
      screen.getByRole("button", { name: openButtonName("early.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("late-target.jpg") }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(
      host.locateCalls.filter(
        (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
      ),
    ).toHaveLength(2);
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(1);
  });

  it("MediaBrowserSession_DeferredTerminalRefresh_UpdatesAnchoredBrowseRowsAndControlsTogether", async () => {
    const later = item(
      "0193b1a4-2222-7222-8222-222222222222",
      LATER,
      "later.jpg",
    );
    const refreshWindow = deferred<Record<string, unknown>>();
    let refreshStarted = false;
    host.statusPayload = {
      status: "ok",
      store: { state: "ready", schemaVersion: 1 },
      capabilities: { fileActions: false, multipleRoots: true },
      roots: [
        {
          ...rootRow,
          scanState: "failed",
          lastScan: { id: "run-0", state: "failed", finishedAt: null },
        },
      ],
    };
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode !== "browse") return defaultLocate(args);
      if (args.cursor === "new-next") {
        return {
          found: true,
          items: [later],
          totalItems: 67004,
          startIndex: 55100,
          revision: 8,
          previousCursor: "back-to-anchor",
          nextCursor: null,
          folderTrails: {},
        };
      }
      if (args.itemId === ITEM_LATE.id) {
        if (refreshStarted) {
          refreshStarted = false;
          return refreshWindow.promise;
        }
        return {
          found: true,
          items: [ITEM_LATE],
          totalItems: 67004,
          startIndex: 55000,
          revision: 7,
          previousCursor: "old-previous",
          nextCursor: "old-next",
          folderTrails: {},
        };
      }
      return defaultLocate(args);
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole("button", {
      name: openButtonName("late-target.jpg"),
    });
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    expect(screen.getByRole("button", { name: "Load earlier" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Load more" })).toBeTruthy();

    // Start a terminal refresh; its locate response is deferred.
    refreshStarted = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === "scan_source")).toBe(
        true,
      ),
    );
    host.statusPayload = {
      status: "ok",
      store: { state: "ready", schemaVersion: 1 },
      capabilities: { fileActions: false, multipleRoots: true },
      roots: [
        {
          ...rootRow,
          revision: 8,
          scanState: "completed",
          lastScan: { id: "run-1", state: "completed", finishedAt: "now" },
        },
      ],
    };
    await act(async () => {
      host.emit!("scan:finished", {
        jobId: "job-1",
        sourceId: SOURCE,
        runId: "run-1",
        seq: 3,
        outcome: {
          state: "completed",
          jobId: "job-1",
          sourceId: SOURCE,
          runId: "run-1",
          foldersSeen: 1,
          itemsSeen: 1,
          itemsAdded: 1,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 8,
          startedAt: "",
          finishedAt: "",
        },
      });
    });
    await waitFor(
      () =>
        expect(
          host.locateCalls.filter(
            (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
          ).length,
        ).toBe(2),
      { timeout: 3000 },
    );
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(0);
    refreshWindow.resolve({
      found: true,
      items: [ITEM_LATE],
      totalItems: 67004,
      startIndex: 55100,
      revision: 8,
      previousCursor: "new-previous",
      nextCursor: "new-next",
      folderTrails: {},
    });
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 3000 },
    );
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    await screen.findByRole(
      "button",
      { name: openButtonName("later.jpg") },
      { timeout: 3000 },
    );
    expect(host.locateCalls.at(-1)).toMatchObject({
      folderId: LATER,
      mode: "browse",
      cursor: "new-next",
      itemId: null,
      limit: 100,
    });
    expect(host.locateCalls.some((call) => call.cursor === "old-next")).toBe(
      false,
    );
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(0);
  });

  it("MediaBrowserSession_TerminalRefreshLosesAnchor_ClearsAnchoredControlsAndFallsBackToRefreshedFirstPage", async () => {
    const early = item(
      "0193b1a4-3333-7333-8333-333333333333",
      LATER,
      "early.jpg",
    );
    let refreshLocate = false;
    host.statusPayload = {
      status: "ok",
      store: { state: "ready", schemaVersion: 1 },
      capabilities: { fileActions: false, multipleRoots: true },
      roots: [
        {
          ...rootRow,
          scanState: "failed",
          lastScan: { id: "run-0", state: "failed", finishedAt: null },
        },
      ],
    };
    host.searchImpl = () => ({
      items: [ITEM_LATE],
      nextCursor: null,
      totalMatches: 1,
      folderTrails: { [LATER]: defaultTrail(LATER) },
      revision: 7,
    });
    host.locateImpl = (args) => {
      if (args.mode !== "browse") return defaultLocate(args);
      if (args.itemId === ITEM_LATE.id) {
        if (refreshLocate) {
          return {
            found: false,
            items: [],
            totalItems: 1,
            startIndex: 0,
            revision: 8,
            previousCursor: null,
            nextCursor: null,
            folderTrails: {},
          };
        }
        return {
          found: true,
          items: [ITEM_LATE],
          totalItems: 67004,
          startIndex: 55000,
          revision: 7,
          previousCursor: "old-previous",
          nextCursor: "old-next",
          folderTrails: {},
        };
      }
      return defaultLocate(args);
    };
    host.listItemsImpl = (args, _call, fallback) => {
      if (args.folderId === LATER) {
        return {
          items: [early],
          nextCursor: null,
          totalItems: 1,
          revision: 8,
        };
      }
      return fallback();
    };
    renderCatalog();
    await openAlpine();
    fireEvent.change(searchBox(), { target: { value: "late" } });
    await screen.findByRole("button", {
      name: openButtonName("late-target.jpg"),
    });
    const card = screen
      .getByRole("button", { name: openButtonName("late-target.jpg") })
      .closest("li")!;
    fireEvent.click(within(card).getByRole("button", { name: "Later" }));
    await waitFor(
      () =>
        expect(document.activeElement?.getAttribute("data-item-id")).toBe(
          ITEM_LATE.id,
        ),
      { timeout: 2000 },
    );
    refreshLocate = true;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(host.calls.some((call) => call.command === "scan_source")).toBe(
        true,
      ),
    );
    host.statusPayload = {
      status: "ok",
      store: { state: "ready", schemaVersion: 1 },
      capabilities: { fileActions: false, multipleRoots: true },
      roots: [
        {
          ...rootRow,
          revision: 8,
          scanState: "completed",
          lastScan: { id: "run-1", state: "completed", finishedAt: "now" },
        },
      ],
    };
    await act(async () => {
      host.emit!("scan:finished", {
        jobId: "job-1",
        sourceId: SOURCE,
        runId: "run-1",
        seq: 3,
        outcome: {
          state: "completed",
          jobId: "job-1",
          sourceId: SOURCE,
          runId: "run-1",
          foldersSeen: 1,
          itemsSeen: 1,
          itemsAdded: 1,
          skipped: 0,
          batchesCommitted: 1,
          partialReasons: [],
          revision: 8,
          startedAt: "",
          finishedAt: "",
        },
      });
    });
    const alert = await screen.findByRole("alert", {}, { timeout: 3000 });
    expect(alert.textContent).toContain(
      "That photo is no longer in this folder.",
    );
    expect(
      screen.getByRole("button", { name: openButtonName("early.jpg") }),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: openButtonName("late-target.jpg") }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Load earlier" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    expect(
      host.locateCalls.filter(
        (call) => call.mode === "browse" && call.itemId === ITEM_LATE.id,
      ),
    ).toHaveLength(2);
    expect(
      host.listItemsCalls.filter((call) => call.folderId === LATER),
    ).toHaveLength(1);
  });
});
