import { describe, expect, it } from "vitest";
import {
  CatalogQueryError,
  catalogFixture,
  createMockCatalog,
} from "./mock-catalog";

const folder = (id: string) =>
  catalogFixture.folders.find((entry) => entry.id === id)!;

function pageItems(
  page: Awaited<ReturnType<ReturnType<typeof createMockCatalog>["searchFolder"]>>,
) {
  return page.items;
}

describe("PX-03-S01 mock catalog fixture", () => {
  it("keeps direct and descendant counts distinct for the eight-level branch", () => {
    expect(folder("alpine-day1").directImageCount).toBe(18);
    expect(folder("alpine-originals").directImageCount).toBe(46);
    expect(folder("alpine").directImageCount).toBe(6);
    expect(folder("alpine").descendantImageCount).toBe(95);
    expect(folder("coast").descendantImageCount).toBe(64);
    expect(folder("field").descendantImageCount).toBe(162);
    expect(folder("alpine-december").directImageCount).toBe(0);
    expect(folder("alpine-december").descendantImageCount).toBe(85);
    expect(folder("archive").descendantImageCount).toBe(0);
  });

  it("keeps duplicate folder names distinct by id and path", () => {
    const originals = catalogFixture.folders.filter(
      (entry) => entry.name === "Originals",
    );
    expect(originals.map((entry) => entry.id).sort()).toEqual([
      "alpine-originals",
      "coast-originals",
    ]);
    expect(new Set(originals.map((entry) => entry.path)).size).toBe(2);
  });

  it("browses only the selected folder's direct images", async () => {
    const catalog = createMockCatalog({ latencyMs: 0 });
    const page = await catalog.browseFolder(
      { folderId: "alpine" },
      new AbortController().signal,
    );
    expect(page.total).toBe(6);
    expect(page.items.every((item) => item.folderId === "alpine")).toBe(true);
    expect(page.scope).toBe("folder");
  });

  it("searches the visible subtree without leaking sibling branches", async () => {
    const catalog = createMockCatalog({ latencyMs: 0 });
    const alpine = await catalog.searchFolder(
      { folderId: "alpine", query: "golden" },
      new AbortController().signal,
    );
    const coast = await catalog.searchFolder(
      { folderId: "coast", query: "golden" },
      new AbortController().signal,
    );
    const root = await catalog.searchFolder(
      { folderId: "field", query: "golden" },
      new AbortController().signal,
    );
    expect(alpine.total).toBe(32);
    expect(coast.total).toBe(20);
    expect(root.total).toBe(52);
    expect(
      alpine.items.every((item) =>
        ["alpine-day1", "alpine-originals"].includes(item.folderId),
      ),
    ).toBe(true);
  });

  it("pages every match once with stable name/id ordering", async () => {
    const catalog = createMockCatalog({ latencyMs: 0, pageSize: 24 });
    const controller = new AbortController();
    const pages = [];
    let cursor: string | null | undefined;
    do {
      const page = await catalog.searchFolder(
        { folderId: "field", query: "golden", cursor },
        controller.signal,
      );
      pages.push(...pageItems(page));
      cursor = page.nextCursor;
    } while (cursor);
    expect(pages).toHaveLength(52);
    expect(new Set(pages.map((item) => item.id)).size).toBe(52);
    const expected = [...pages].sort(
      (a, b) =>
        a.name.localeCompare(b.name, "en", { sensitivity: "base" }) ||
        a.id.localeCompare(b.id),
    );
    expect(pages.map((item) => item.id)).toEqual(expected.map((item) => item.id));
    expect(pages[0].name.localeCompare(pages.at(-1)!.name)).toBeLessThanOrEqual(0);
  });

  it("fails the first read once and succeeds on retry", async () => {
    const catalog = createMockCatalog({
      latencyMs: 0,
      failFirstLoad: true,
    });
    await expect(
      catalog.browseFolder({ folderId: "alpine" }, new AbortController().signal),
    ).rejects.toMatchObject({ code: "folder_unavailable", retryable: true });
    const retry = await catalog.browseFolder(
      { folderId: "alpine" },
      new AbortController().signal,
    );
    expect(retry.total).toBe(6);
  });

  it("fails a later page once while preserving the first page", async () => {
    const catalog = createMockCatalog({
      latencyMs: 0,
      failFirstPage: true,
    });
    const first = await catalog.searchFolder(
      { folderId: "field", query: "golden" },
      new AbortController().signal,
    );
    await expect(
      catalog.searchFolder(
        { folderId: "field", query: "golden", cursor: first.nextCursor },
        new AbortController().signal,
      ),
    ).rejects.toBeInstanceOf(CatalogQueryError);
    const retry = await catalog.searchFolder(
      { folderId: "field", query: "golden", cursor: first.nextCursor },
      new AbortController().signal,
    );
    expect(retry.items).toHaveLength(24);
    expect(retry.nextCursor).toBe("48");
  });

  it("rejects an aborted read", async () => {
    const catalog = createMockCatalog({ latencyMs: 50 });
    const controller = new AbortController();
    const pending = catalog.browseFolder({ folderId: "alpine" }, controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects an invalid cursor with a typed retryable error", async () => {
    const catalog = createMockCatalog({ latencyMs: 0 });
    await expect(
      catalog.browseFolder(
        { folderId: "alpine", cursor: "999" },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: "invalid_cursor", retryable: true });
  });
});
