// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CatalogItem,
  CatalogPage,
  MockCatalog,
  SearchPageRequest,
} from "./mock-catalog";
import { useScopeSession } from "./use-scope-session";

function item(id: string, name: string): CatalogItem {
  return { id, folderId: "field", name, width: 100, height: 100 };
}

function page(
  items: CatalogItem[],
  scope: CatalogPage["scope"],
  extra: Partial<CatalogPage> = {},
): CatalogPage {
  return {
    items,
    total: items.length,
    nextCursor: null,
    revision: "rev-1",
    scope,
    ...extra,
  };
}

function deferredPage() {
  let resolve!: (value: CatalogPage) => void;
  const promise = new Promise<CatalogPage>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("scoped search request ordering", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ignores a stale response that resolves after the current query", async () => {
    const pending = new Map<string, ReturnType<typeof deferredPage>>();
    const catalog = {
      folders: [
        {
          id: "field",
          name: "Field notes",
          path: "Media / Field notes",
          directImageCount: 0,
          descendantImageCount: 0,
        },
      ],
      items: [],
      pageSize: 24,
      getFolder: () => undefined,
      browseFolder: async () => page([], "folder"),
      searchFolder: vi.fn((request: SearchPageRequest) => {
        const entry = deferredPage();
        pending.set(request.query, entry);
        return entry.promise;
      }),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "field" }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status).toBe("ready");

    act(() => result.current.setSearch("golden"));
    act(() => vi.advanceTimersByTime(220));
    expect(pending.has("golden")).toBe(true);

    act(() => result.current.setSearch("gold"));
    act(() => vi.advanceTimersByTime(220));
    expect(pending.has("gold")).toBe(true);

    await act(async () => {
      pending.get("gold")!.resolve(page([item("current", "gold.jpg")], "subtree-search"));
      await pending.get("gold")!.promise;
    });
    expect(result.current.items.map((entry) => entry.name)).toEqual(["gold.jpg"]);

    await act(async () => {
      pending
        .get("golden")!
        .resolve(page([item("stale", "golden.jpg")], "subtree-search"));
      await pending.get("golden")!.promise;
    });
    expect(result.current.items.map((entry) => entry.name)).toEqual(["gold.jpg"]);
    expect(result.current.total).toBe(1);
  });

  it("rejects a captured selection while a query is pending", async () => {
    const catalog = {
      folders: [
        {
          id: "field",
          name: "Field notes",
          path: "Media / Field notes",
          directImageCount: 1,
          descendantImageCount: 1,
        },
      ],
      items: [],
      pageSize: 24,
      getFolder: () => undefined,
      browseFolder: async () => page([item("one", "one.jpg")], "folder"),
      searchFolder: async () => page([], "subtree-search"),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "field" }),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.status).toBe("ready");

    act(() => result.current.beginSelection("one"));
    expect(result.current.selectionMode).toBe(true);
    act(() => result.current.cancelSelection());

    act(() => result.current.setSearch("golden"));
    act(() => result.current.beginSelection("one"));
    expect(result.current.selectionMode).toBe(false);

    act(() => vi.advanceTimersByTime(220));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.beginSelection("one"));
    expect(result.current.selectionMode).toBe(false);
  });

  it("appends page IDs in exact order", async () => {
    const catalog = {
      folders: [
        { id: "field", name: "Field notes", path: "Media / Field notes", directImageCount: 4, descendantImageCount: 4 },
      ],
      items: [],
      pageSize: 2,
      getFolder: () => undefined,
      browseFolder: async (request: { folderId: string; cursor?: string }) =>
        request.cursor
          ? page([item("c", "c.jpg"), item("d", "d.jpg")], "folder", {
              total: 4,
            })
          : page([item("a", "a.jpg"), item("b", "b.jpg")], "folder", {
              nextCursor: "next",
            }),
      searchFolder: async () => page([], "subtree-search"),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "field" }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["a", "b"]);
    await act(async () => {
      await result.current.loadMore();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
    expect(result.current.total).toBe(4);
    expect(result.current.nextCursor).toBe(null);
  });

  it("ignores a previous folder page that completes after the new folder commits", async () => {
    const oldPage = deferredPage();
    const catalog = {
      folders: [
        { id: "a", name: "A", path: "Media / A", directImageCount: 1, descendantImageCount: 1 },
        { id: "b", name: "B", path: "Media / B", directImageCount: 1, descendantImageCount: 1 },
      ],
      items: [],
      pageSize: 24,
      getFolder: () => undefined,
      browseFolder: vi.fn(async (request: { folderId: string; cursor?: string }) => {
        if (request.folderId === "a" && !request.cursor)
          return page([item("a1", "a1.jpg")], "folder", { nextCursor: "a-next" });
        if (request.folderId === "a") return oldPage.promise;
        return page([item("b1", "b1.jpg")], "folder");
      }),
      searchFolder: async () => page([], "subtree-search"),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "a" }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["a1"]);

    act(() => {
      void result.current.loadMore();
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.pageStatus).toBe("loading");

    act(() => result.current.selectFolder("b"));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["b1"]);

    await act(async () => {
      oldPage.resolve(
        page([item("a2", "a2.jpg")], "folder", {
          nextCursor: "a-more",
          total: 99,
        }),
      );
      await oldPage.promise;
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["b1"]);
    expect(result.current.total).toBe(1);
    expect(result.current.nextCursor).toBe(null);
    expect(result.current.pageStatus).toBe("idle");
  });

  it("ignores a previous query page that completes after the new query commits", async () => {
    const oldPage = deferredPage();
    const catalog = {
      folders: [
        { id: "field", name: "Field notes", path: "Media / Field notes", directImageCount: 1, descendantImageCount: 1 },
      ],
      items: [],
      pageSize: 24,
      getFolder: () => undefined,
      browseFolder: async () => page([item("base", "base.jpg")], "folder"),
      searchFolder: vi.fn(async (request: SearchPageRequest) => {
        if (request.query === "golden" && !request.cursor)
          return page([item("g1", "g1.jpg")], "subtree-search", {
            nextCursor: "g-next",
          });
        if (request.query === "golden") return oldPage.promise;
        return page([item("g2", "g2.jpg")], "subtree-search");
      }),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "field" }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.setSearch("golden"));
    act(() => vi.advanceTimersByTime(220));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["g1"]);

    act(() => {
      void result.current.loadMore();
    });
    await act(async () => {
      await Promise.resolve();
    });
    act(() => result.current.setSearch("gold"));
    act(() => vi.advanceTimersByTime(220));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["g2"]);

    await act(async () => {
      oldPage.resolve(
        page([item("old", "old.jpg")], "subtree-search", {
          nextCursor: "old-next",
          total: 99,
        }),
      );
      await oldPage.promise;
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["g2"]);
    expect(result.current.total).toBe(1);
    expect(result.current.nextCursor).toBe(null);
    expect(result.current.pageStatus).toBe("idle");
  });

  it("keeps pending feedback while an older debounce response settles", async () => {
    const pending = new Map<string, ReturnType<typeof deferredPage>>();
    const catalog = {
      folders: [
        { id: "field", name: "Field notes", path: "Media / Field notes", directImageCount: 0, descendantImageCount: 0 },
      ],
      items: [],
      pageSize: 24,
      getFolder: () => undefined,
      browseFolder: async () => page([], "folder"),
      searchFolder: vi.fn((request: SearchPageRequest) => {
        const entry = deferredPage();
        pending.set(request.query, entry);
        return entry.promise;
      }),
    } as unknown as MockCatalog;

    const { result } = renderHook(() =>
      useScopeSession({ catalog, initialFolderId: "field" }),
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => result.current.setSearch("golden"));
    act(() => vi.advanceTimersByTime(220));
    expect(pending.has("golden")).toBe(true);
    act(() => result.current.setSearch("gold"));

    await act(async () => {
      pending
        .get("golden")!
        .resolve(page([item("old", "old.jpg")], "subtree-search"));
      await pending.get("golden")!.promise;
    });
    expect(result.current.items.map((entry) => entry.id)).toEqual(["old"]);
    expect(result.current.searchPending).toBe(true);
    expect(result.current.resultScope?.query).toBe("golden");
  });
});
