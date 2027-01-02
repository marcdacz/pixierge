import { test, expect, type Page } from "@playwright/test";
import { checkAccessibility } from "../support/accessibility";

async function checkA11y(page: Page) {
  // Park the pointer away from folder-tile hover surfaces (pre-existing token
  // contrast issue recorded by PX-03-T02).
  await page.mouse.move(0, 0);
  await checkAccessibility(page);
}

// PX-03-T03 browser checks: the real production bridge, session hook and UI
// run unchanged; only the host IPC boundary is stubbed with the approved
// search_items shape, folder trails and revision-safe cursors.

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
const APP =
  process.env.PX_APP_URL ??
  `http://127.0.0.1:${process.env.PX_APP_PORT ?? "5174"}/`;

async function installHost(page: Page) {
  await page.addInitScript(
    ({ token }) => {
      const ROOT = "root-a";
      const SOURCE = "source-a";
      const item = (
        id: string,
        folderId: string,
        name: string,
        extension = "png",
      ) => ({
        id,
        folderId,
        name,
        extension,
        byteSize: 68,
        modifiedAt: "2026-12-12T00:00:00Z",
      });
      const folder = (
        id: string,
        parentId: string,
        name: string,
        relativePath = name,
        depth = 1,
      ) => ({
        id,
        parentId,
        name,
        relativePath,
        depth,
        childFolderCount: 0,
        itemCount: 0,
        descendantItemCount: 1,
      });
      const PREVIEW_PNG = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (character) => character.charCodeAt(0),
      ).buffer;

      const folders = [
        folder("alpine", ROOT, "Alpine"),
        folder("year", "alpine", "2024", "Alpine/2024", 2),
        folder("cafe", ROOT, "Café"),
        folder(
          "deep-root",
          "alpine",
          "Expedition originals north face",
          "Alpine/Expedition originals north face",
          2,
        ),
        folder(
          "deep-mid",
          "deep-root",
          "Second very long folder segment for overflow",
          "Alpine/Expedition originals north face/Second very long folder segment for overflow",
          3,
        ),
        folder(
          "deep",
          "deep-mid",
          "Destination deep folder with a long name",
          "Alpine/Expedition originals north face/Second very long folder segment for overflow/Destination deep folder with a long name",
          4,
        ),
        folder(
          "deep2-mid",
          "deep-root",
          "Second copy segment",
          "Alpine/Expedition originals north face/Second copy segment",
          3,
        ),
        folder(
          "deep2",
          "deep2-mid",
          "Destination copy folder",
          "Alpine/Expedition originals north face/Second copy segment/Destination copy folder",
          4,
        ),
      ];

      const baseItems = [
        item("item-a", "alpine", "Mountain.JPG", "jpg"),
        item("item-b", "alpine", "beach.jpg", "jpg"),
        item("item-c", "year", "mountain.jpg", "jpg"),
        item("item-e", "cafe", "beach.jpg", "jpg"),
        item("item-f", "cafe", "Café.jpg", "jpg"),
        item("item-cover", ROOT, "cover.jpg", "jpg"),
        item("item-p1", "alpine", "page-one.jpg", "jpg"),
        item("item-p2", "year", "page-two.jpg", "jpg"),
        item("item-p3", "year", "page-three.jpg", "jpg"),
        item("item-deep-target", "deep", "late-target.jpg", "jpg"),
        item("item-0-late-dup", "deep2", "late-target.jpg", "jpg"),
      ];

      const state = {
        revision: 7,
        folders,
        baseItems,
        extraSearchItems: [] as ReturnType<typeof item>[],
        deletedIds: [] as string[],
        itemPages: {} as Record<string, ReturnType<typeof item>[][]>,
        locateCalls: [] as Record<string, unknown>[],
        locatePageSize: null as number | null,
        searchPageSize: null as number | null,
        searchDelays: [] as number[],
        searchHold: false,
        releaseSearch: null as null | (() => void),
        searchFailNext: false,
        searchFailCursorNext: false,
        staleCursorNext: false,
        staleAddItem: false,
        searchCalls: [] as Record<string, unknown>[],
        listItemsCalls: [] as Record<string, unknown>[],
        foldersCalls: [] as Record<string, unknown>[],
        roots: [
          {
            sourceId: SOURCE,
            displayName: "Pictures",
            rootFolderId: ROOT,
            availability: "available",
            scanState: "completed",
            revision: 7,
            folderCount: folders.length,
            itemCount: baseItems.length,
            lastScan: null,
          },
        ],
      };

      const listeners = new Map<string, (event: unknown) => void>();
      const callbacks = new Map<number, (event: unknown) => void>();
      let nextCallback = 1;

      const subtree = (folderId: string) => {
        const ids = new Set([folderId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const entry of state.folders) {
            if (
              entry.parentId &&
              ids.has(entry.parentId) &&
              !ids.has(entry.id)
            ) {
              ids.add(entry.id);
              changed = true;
            }
          }
        }
        return ids;
      };

      const fold = (value: string) => value.normalize("NFC").toLowerCase();

      const segmentMatches = (name: string, pattern: string) => {
        const escaped = pattern
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, ".*");
        return new RegExp(`^${escaped}$`, "u").test(name);
      };

      const trailFor = (folderId: string) => {
        const byId = new Map(state.folders.map((entry) => [entry.id, entry]));
        const trail: { id: string; name: string }[] = [];
        const seen = new Set<string>();
        let current = byId.get(folderId);
        while (current && !seen.has(current.id)) {
          seen.add(current.id);
          trail.unshift({ id: current.id, name: current.name });
          current =
            current.parentId === ROOT
              ? ({ id: ROOT, name: "Pictures" } as any)
              : current.parentId
                ? byId.get(current.parentId)
                : undefined;
        }
        if (!trail.length || trail[0].id !== ROOT) {
          trail.unshift({ id: ROOT, name: "Pictures" });
        }
        return trail;
      };

      const browseRows = (folderId: string) => {
        const deleted = new Set(state.deletedIds);
        const pages = state.itemPages[folderId];
        const rows = pages
          ? pages.flat()
          : state.baseItems.filter((entry) => entry.folderId === folderId);
        const seen = new Set<string>();
        return rows
          .filter((entry) => {
            if (deleted.has(entry.id) || seen.has(entry.id)) return false;
            seen.add(entry.id);
            return true;
          })
          .sort((left, right) => {
            const order = fold(left.name).localeCompare(fold(right.name));
            return order || left.id.localeCompare(right.id);
          });
      };

      const searchRows = (args: Record<string, any>) => {
        const scope = subtree(args.folderId);
        const filename = fold(String(args.filenameText ?? "").trim());
        const pattern = args.folderPattern
          ? fold(String(args.folderPattern)).split("/")
          : null;
        const matchedFolders = new Set<string>();
        if (pattern) {
          for (const entry of state.folders) {
            const segments = fold(entry.relativePath).split("/");
            if (
              segments.length === pattern.length &&
              pattern.every((part: string, index: number) =>
                segmentMatches(segments[index], part),
              )
            ) {
              for (const id of subtree(entry.id)) matchedFolders.add(id);
            }
          }
        }
        const deleted = new Set(state.deletedIds);
        return [...state.baseItems, ...state.extraSearchItems]
          .filter(
            (entry) =>
              scope.has(entry.folderId) &&
              (!pattern || matchedFolders.has(entry.folderId)) &&
              !deleted.has(entry.id) &&
              (!filename || fold(entry.name).includes(filename)),
          )
          .sort((left, right) => {
            const order = fold(left.name).localeCompare(fold(right.name));
            return order || left.id.localeCompare(right.id);
          });
      };

      const buildSearch = (args: Record<string, any>) => {
        const rows = searchRows(args);
        const limit = state.searchPageSize ?? Number(args.limit ?? 100);
        const offset = args.cursor
          ? Number(String(args.cursor).replace("offset:", ""))
          : 0;
        const page = rows.slice(offset, offset + limit);
        const nextCursor =
          offset + limit < rows.length ? `offset:${offset + limit}` : null;
        const trails: Record<string, { id: string; name: string }[]> = {};
        for (const entry of page)
          trails[entry.folderId] = trailFor(entry.folderId);
        return {
          items: page,
          nextCursor,
          ...(args.cursor ? {} : { totalMatches: rows.length }),
          folderTrails: trails,
          revision: state.revision,
        };
      };

      const buildLocate = (args: Record<string, any>) => {
        const mode = String(args.mode);
        const folderId = String(args.folderId);
        const filenameText = args.filenameText ?? null;
        const folderPattern = args.folderPattern ?? null;
        const limit = state.locatePageSize ?? Number(args.limit ?? 100);
        const rows =
          mode === "search" ? searchRows(args) : browseRows(folderId);
        const trailsFor = (page: ReturnType<typeof browseRows>) => {
          if (mode !== "search") return {};
          const trails: Record<string, { id: string; name: string }[]> = {};
          for (const entry of page)
            trails[entry.folderId] = trailFor(entry.folderId);
          return trails;
        };
        const encode = (
          direction: "previous" | "next",
          boundary: number,
          anchor: string,
        ) =>
          JSON.stringify({
            v: 3,
            revision: state.revision,
            mode,
            folderId,
            filenameText,
            folderPattern,
            limit,
            direction,
            boundary,
            anchor,
          });
        const windowAt = (start: number, anchor: string) => {
          const end = Math.min(rows.length, start + limit);
          const page = rows.slice(start, end);
          return {
            found: true,
            items: page,
            totalItems: rows.length,
            startIndex: start,
            revision: state.revision,
            previousCursor:
              start > 0 ? encode("previous", start, anchor) : null,
            nextCursor: end < rows.length ? encode("next", end, anchor) : null,
            folderTrails: trailsFor(page),
          };
        };
        if (typeof args.cursor === "string") {
          let cursor: Record<string, any>;
          try {
            cursor = JSON.parse(args.cursor);
          } catch {
            throw {
              code: "INVALID_REQUEST",
              message: "The request is invalid.",
              retryable: false,
            };
          }
          if (
            cursor.revision !== state.revision ||
            cursor.mode !== mode ||
            cursor.folderId !== folderId ||
            cursor.filenameText !== filenameText ||
            cursor.folderPattern !== folderPattern ||
            cursor.limit !== limit
          ) {
            throw {
              code: "STALE_CURSOR",
              message: "This list changed. Reload it.",
              retryable: true,
            };
          }
          const anchorExists = rows.some((entry) => entry.id === cursor.anchor);
          if (!anchorExists) {
            throw {
              code: "STALE_CURSOR",
              message: "This list changed. Reload it.",
              retryable: true,
            };
          }
          const start =
            cursor.direction === "previous"
              ? Math.max(0, cursor.boundary - limit)
              : cursor.boundary;
          return windowAt(start, cursor.anchor);
        }
        const itemId = String(args.itemId ?? "");
        const index = rows.findIndex((entry) => entry.id === itemId);
        if (index < 0) {
          return {
            found: false,
            items: [],
            totalItems: rows.length,
            startIndex: 0,
            revision: state.revision,
            previousCursor: null,
            nextCursor: null,
            folderTrails: {},
          };
        }
        const start = Math.floor(index / limit) * limit;
        return windowAt(start, itemId);
      };

      const invoke = async (
        command: string,
        args: Record<string, any> = {},
      ) => {
        if (command === "plugin:event|listen") {
          const handler = callbacks.get(Number(args.handler));
          if (handler) listeners.set(String(args.event), handler);
          return 1;
        }
        if (command === "plugin:event|unlisten") {
          listeners.delete(String(args.event));
          return null;
        }
        switch (command) {
          case "catalog_status":
            return {
              status: "ok",
              store: { state: "ready", schemaVersion: 1 },
              capabilities: { fileActions: false, multipleRoots: true },
              roots: state.roots,
            };
          case "list_folders": {
            state.foldersCalls.push(args);
            const parentId = args.parentId ?? null;
            const rows =
              !parentId || parentId === ROOT
                ? state.folders.filter((entry) => entry.parentId === ROOT)
                : state.folders.filter((entry) => entry.parentId === parentId);
            return {
              folders: rows,
              nextCursor: null,
              revision: state.revision,
            };
          }
          case "list_items": {
            state.listItemsCalls.push(args);
            const folderId = String(args.folderId);
            const pages = state.itemPages[folderId] ?? [
              state.baseItems.filter((entry) => entry.folderId === folderId),
            ];
            const index = args.cursor
              ? Number(String(args.cursor).split(":")[1])
              : 0;
            const rows = pages[index] ?? [];
            const total = pages.reduce((sum, page) => sum + page.length, 0);
            return {
              items: rows,
              nextCursor: index + 1 < pages.length ? `list:${index + 1}` : null,
              totalItems: total,
              revision: state.revision,
            };
          }
          case "search_items": {
            state.searchCalls.push(args);
            if (state.searchHold) {
              await new Promise<void>((resolve) => {
                state.releaseSearch = resolve;
              });
              state.releaseSearch = null;
              state.searchHold = false;
            }
            if (state.searchFailNext) {
              state.searchFailNext = false;
              throw {
                code: "STORE_UNAVAILABLE",
                message: "The library store cannot be opened. Try again.",
                retryable: true,
              };
            }
            if (args.cursor && state.searchFailCursorNext) {
              state.searchFailCursorNext = false;
              throw {
                code: "STORE_UNAVAILABLE",
                message: "The library store cannot be opened. Try again.",
                retryable: true,
              };
            }
            if (args.cursor && state.staleCursorNext) {
              state.staleCursorNext = false;
              if (state.staleAddItem) {
                state.staleAddItem = false;
                state.extraSearchItems.push(
                  item("item-stale-new", "alpine", "page-zero-new.jpg", "jpg"),
                );
              }
              state.revision += 1;
              state.roots[0].revision = state.revision;
              throw {
                code: "STALE_CURSOR",
                message: "This list changed. Reload it.",
                retryable: true,
              };
            }
            const response = buildSearch(args);
            const delay = state.searchDelays.shift() ?? 0;
            if (delay)
              await new Promise((resolve) => setTimeout(resolve, delay));
            return response;
          }
          case "locate_catalog_item": {
            state.locateCalls.push(args);
            return buildLocate(args);
          }
          case "read_preview":
            return PREVIEW_PNG;
          default:
            throw {
              code: "INVALID_REQUEST",
              message: "unexpected command: " + command,
              retryable: false,
            };
        }
      };

      (window as any).__PIXIERGE_DOCUMENT_TOKEN__ = token;
      (window as any).__PX__ = { state };
      (window as any).__TAURI_INTERNALS__ = {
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
    },
    { token: TOKEN },
  );
}

const sidebar = (page: Page) =>
  page.getByRole("navigation", { name: "Folders" });
const searchBox = (page: Page) =>
  page.getByRole("searchbox", { name: "Search this folder" });

async function openAlpine(page: Page) {
  await expect(
    sidebar(page).getByRole("button", { name: /^Alpine / }),
  ).toBeVisible();
  await sidebar(page)
    .getByRole("button", { name: /^Alpine / })
    .click();
  await expect(
    page.getByRole("button", { name: "Open Mountain.JPG", exact: true }),
  ).toBeVisible();
}

test("scoped search keeps duplicate IDs distinct, excludes outside matches and clears to browse across themes and widths", async ({
  page,
}) => {
  await installHost(page);
  await page.goto(APP);
  await openAlpine(page);
  await searchBox(page).fill('folder:"Alp*" mountain');
  await expect(page.getByTestId("search-scope")).toContainText("2 matches");
  const orderedIds = await page
    .locator("[data-search-result-id]")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-search-result-id")),
    );
  expect(orderedIds).toEqual(["item-a", "item-c"]);
  await expect(
    page.getByRole("button", {
      name: "Open Mountain.JPG in Pictures / Alpine",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "Open mountain.jpg in Pictures / Alpine / 2024",
      exact: true,
    }),
  ).toBeVisible();
  await expect(page.locator('[data-search-result-id="item-a"]')).toBeVisible();
  await expect(page.locator('[data-search-result-id="item-c"]')).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Open cover\.jpg(?: in |$)/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Open beach\.jpg(?: in |$)/ }),
  ).toHaveCount(0);
  await checkA11y(page);

  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(page.locator(".pixierge")).toHaveAttribute(
    "data-theme",
    "light",
  );
  await checkA11y(page);

  await page.setViewportSize({ width: 390, height: 844 });
  const overflow = await page.evaluate(() => ({
    document: document.documentElement.scrollWidth - innerWidth,
    body: document.body.scrollWidth - innerWidth,
  }));
  expect(overflow).toEqual({ document: 0, body: 0 });
  await checkA11y(page);

  await page
    .getByRole("search", { name: "Current folder search" })
    .getByRole("button", { name: "Clear search" })
    .click();
  await expect(
    page.getByRole("button", { name: /^Open beach\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Open mountain\.jpg(?: in |$)/ }),
  ).toHaveCount(0);
});

test("debounced queries discard stale responses and search pages retry and recover from STALE_CURSOR", async ({
  page,
}) => {
  await installHost(page);
  await page.goto(APP);
  await openAlpine(page);

  await page.evaluate(() => {
    (window as any).__PX__.state.searchDelays.push(500, 50);
  });
  await searchBox(page).fill("beach");
  await page.waitForTimeout(260);
  await searchBox(page).fill("mountain");
  await expect(page.getByTestId("search-scope")).toContainText("2 matches");
  await expect(
    page.getByRole("button", { name: /^Open mountain\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await page.waitForTimeout(450);
  // The late beach response was discarded: its single match never replaced
  // the newer mountain result set.
  await expect(page.getByTestId("search-scope")).toContainText("2 matches");
  await expect(
    page.getByRole("button", { name: /^Open beach\.jpg(?: in |$)/ }),
  ).toHaveCount(0);

  // Paging: fail the next cursor once, keep the valid first page and retry.
  await page.evaluate(() => {
    (window as any).__PX__.state.searchPageSize = 1;
    (window as any).__PX__.state.searchFailCursorNext = true;
  });
  await searchBox(page).fill("page");
  await expect(page.getByTestId("search-scope")).toContainText("3 matches");
  await expect(
    page.getByRole("button", { name: /^Open page-one\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();
  const pageAlert = page.getByRole("alert");
  await expect(pageAlert).toContainText("The library store cannot be opened.");
  await expect(
    page.getByRole("button", { name: /^Open page-one\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await pageAlert.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByRole("button", { name: /^Open page-three\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Open page-one\.jpg(?: in |$)/ }),
  ).toBeVisible();

  // STALE_CURSOR reloads page one at the new revision rather than retrying
  // the obsolete cursor and mixing pages.
  await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    state.staleCursorNext = true;
    state.staleAddItem = true;
  });
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByTestId("search-scope")).toContainText("4 matches");
  await expect(
    page.getByRole("button", { name: /^Open page-one\.jpg(?: in |$)/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Open page-three\.jpg(?: in |$)/ }),
  ).toHaveCount(0);
  const calls = await page.evaluate(
    () => (window as any).__PX__.state.searchCalls,
  );
  const lastTwo = calls.slice(-2);
  expect(String(lastTwo[0].cursor)).toContain("offset:");
  expect(lastTwo[1].cursor).toBeNull();
  await checkA11y(page);
});

test("result breadcrumbs collapse by width, overflow by keyboard, reveal a later page without selection and restore the search", async ({
  page,
}) => {
  await installHost(page);
  await page.goto(APP);
  await openAlpine(page);
  await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    const target = state.baseItems.find(
      (entry: any) => entry.id === "item-deep-target",
    );
    const filler = (index: number) => ({
      id: `filler-${index}`,
      folderId: "deep",
      name: `filler-${String(index).padStart(3, "0")}.jpg`,
      extension: "jpg",
      byteSize: 68,
      modifiedAt: "2026-12-12T00:00:00Z",
    });
    state.itemPages.deep = [
      Array.from({ length: 200 }, (_, index) => filler(index)),
      Array.from({ length: 200 }, (_, index) => filler(index + 200)),
      [
        ...Array.from({ length: 50 }, (_, index) => filler(index + 400)),
        target,
      ],
    ];
    state.searchPageSize = 1;
  });
  const wildcardQuery = 'folder:"*/*/*/*" late';
  await searchBox(page).fill(wildcardQuery);
  await expect(page.getByTestId("search-scope")).toContainText("2 matches");
  // Same-name results are distinguished by path for assistive technology.
  await expect(
    page.locator(
      '[data-search-result-id="item-0-late-dup"] .search-result-open',
    ),
  ).toHaveAttribute(
    "aria-label",
    "Open late-target.jpg in Pictures / Alpine / Expedition originals north face / Second copy segment / Destination copy folder",
  );
  await page.getByRole("button", { name: "Load more" }).click();
  const card = page.locator('[data-search-result-id="item-deep-target"]');
  const more = card.getByRole("button", { name: /Show \d+ hidden folders/ });
  await expect(more).toBeVisible();
  await more.focus();
  await page.keyboard.press("Enter");
  const popover = page.getByRole("dialog", { name: "Hidden folders" });
  await expect(popover).toBeVisible();
  await expect(popover.getByRole("button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(popover).toHaveCount(0);
  await expect(more).toBeFocused();
  const focusStyle = await more.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      offset: style.outlineOffset,
      width: style.outlineWidth,
      style: style.outlineStyle,
    };
  });
  expect(focusStyle).toEqual({
    offset: "-2px",
    width: "2px",
    style: "solid",
  });
  await checkA11y(page);

  // Opening the destination clears search, resolves the exact ID with one
  // bounded locate window and focuses the exact tile in the virtual grid
  // without asking for preceding list_items pages.
  const destination = card.getByRole("button", {
    name: "Destination deep folder with a long name",
    exact: true,
  });
  await destination.click();
  await expect(searchBox(page)).toHaveValue("");
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          document.activeElement?.getAttribute("data-item-id"),
        ),
      {
        timeout: 5000,
      },
    )
    .toBe("item-deep-target");
  const revealLocate = await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    return {
      call: state.locateCalls.at(-1),
      listItemsForDeep: state.listItemsCalls.filter(
        (call: any) => call.folderId === "deep",
      ).length,
    };
  });
  expect(revealLocate.call).toMatchObject({
    folderId: "deep",
    mode: "browse",
    filenameText: null,
    folderPattern: null,
    itemId: "item-deep-target",
    limit: 100,
    cursor: null,
  });
  expect(revealLocate.listItemsForDeep).toBe(0);
  const visible = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const scroller = active?.closest(".grid-scroll") as HTMLElement | null;
    if (!active || !scroller) return false;
    const target = active.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    return (
      target.top >= view.top - 1 &&
      target.bottom <= view.bottom + 1 &&
      scroller.scrollTop > 0 &&
      active.getAttribute("aria-pressed") === null
    );
  });
  expect(visible).toBe(true);
  await checkA11y(page);

  // Back to search restores the wildcard query and subtree, resolves the
  // exact result at the new revision with one locate window and focuses the
  // same item id without front-to-anchor search paging.
  await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    state.revision += 1;
    state.roots[0].revision = state.revision;
  });
  const back = page.getByRole("button", { name: /Back to search/ });
  await expect(back).toBeVisible();
  await back.click();
  await expect(searchBox(page)).toHaveValue(wildcardQuery);
  await expect
    .poll(() =>
      page.evaluate(() =>
        document.activeElement
          ?.closest("[data-search-result-id]")
          ?.getAttribute("data-search-result-id"),
      ),
    )
    .toBe("item-deep-target");
  await expect(page.getByTestId("search-scope")).toContainText("2 matches");
  const restoreEvidence = await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    return {
      locate: state.locateCalls.at(-1),
      searchCalls: state.searchCalls.length,
    };
  });
  expect(restoreEvidence.locate).toMatchObject({
    folderId: "alpine",
    mode: "search",
    filenameText: "late",
    folderPattern: "*/*/*/*",
    itemId: "item-deep-target",
    limit: 100,
    cursor: null,
  });
  expect(restoreEvidence.searchCalls).toBe(2);
  await expect(
    page.locator('[data-search-result-id="item-0-late-dup"]'),
  ).toBeVisible();
  await checkA11y(page);

  // If the refreshed search no longer contains the photo, keep the refreshed
  // results, focus the search field and announce the outcome.
  await page
    .locator('[data-search-result-id="item-deep-target"]')
    .getByRole("button", {
      name: "Destination deep folder with a long name",
      exact: true,
    })
    .click();
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.getAttribute("data-item-id")),
    )
    .toBe("item-deep-target");
  await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    state.deletedIds.push("item-deep-target");
    state.revision += 1;
    state.roots[0].revision = state.revision;
  });
  await page.getByRole("button", { name: /Back to search/ }).click();
  await expect(searchBox(page)).toBeFocused();
  await expect(page.getByTestId("search-announcement")).toContainText(
    "This photo is no longer in the search results.",
  );
  await expect(page.getByTestId("search-scope")).toContainText("1 match");
  await expect(
    page.locator('[data-search-result-id="item-0-late-dup"]'),
  ).toBeVisible();
  await checkA11y(page);
});

test("pending, empty/no-match and selection-disabled search states keep axe coverage across widths and themes", async ({
  page,
}) => {
  await installHost(page);
  await page.goto(APP);
  await openAlpine(page);
  const setTheme = async (theme: "dark" | "light") => {
    const current = await page.locator(".pixierge").getAttribute("data-theme");
    if (current !== theme) {
      await page
        .getByRole("button", {
          name:
            theme === "light"
              ? "Switch to light theme"
              : "Switch to dark theme",
        })
        .click();
    }
    await expect(page.locator(".pixierge")).toHaveAttribute(
      "data-theme",
      theme,
    );
    // Let the established 120ms control colour transition settle before axe
    // samples contrast.
    await page.waitForTimeout(180);
  };
  const narrow = () => page.setViewportSize({ width: 390, height: 844 });
  const desktop = () => page.setViewportSize({ width: 1280, height: 800 });
  const auditWhile = async (assertState: () => Promise<void>) => {
    await assertState();
    await checkA11y(page);
    await assertState();
  };

  // Empty/no-match state: desktop and narrow, both themes.
  const expectEmpty = async () => {
    await expect(
      page.getByRole("heading", { name: "No matching images" }),
    ).toBeVisible();
    await expect(page.getByTestId("search-announcement")).toContainText(
      "0 matches for no-such-file in Alpine and its subfolders.",
    );
  };
  await setTheme("dark");
  await desktop();
  await searchBox(page).fill("no-such-file");
  await auditWhile(expectEmpty);
  await narrow();
  await auditWhile(expectEmpty);
  await setTheme("light");
  await auditWhile(expectEmpty);
  await desktop();
  await auditWhile(expectEmpty);

  // Pending state: hold the response until every width/theme audit finishes,
  // asserting the loading heading, enabled field and live announcement at each.
  const expectPending = async () => {
    await expect(
      page.getByRole("heading", { name: "Searching filenames" }),
    ).toBeVisible();
    await expect(searchBox(page)).toBeEnabled();
    await expect(page.getByTestId("search-announcement")).toContainText(
      "Searching filenames in Alpine and its subfolders.",
    );
  };
  await setTheme("dark");
  await desktop();
  await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    state.searchHold = true;
    state.releaseSearch = null;
  });
  await searchBox(page).fill("mountain");
  await auditWhile(expectPending);
  await narrow();
  await auditWhile(expectPending);
  await setTheme("light");
  await auditWhile(expectPending);
  await desktop();
  await auditWhile(expectPending);
  const held = await page.evaluate(() => {
    const state = (window as any).__PX__.state;
    return {
      searchHold: state.searchHold,
      hasRelease: Boolean(state.releaseSearch),
    };
  });
  expect(held).toEqual({ searchHold: true, hasRelease: true });
  await page.evaluate(() => {
    (window as any).__PX__.state.releaseSearch?.();
  });
  await expect(page.getByTestId("search-scope")).toContainText("2 matches", {
    timeout: 6000,
  });

  // Selection-disabled state: all four width/theme combinations with the
  // disabled field and visible result retained at every audit.
  const expectSelectionDisabled = async () => {
    await expect(searchBox(page)).toBeDisabled();
    await expect(
      page.locator('[data-search-result-id="item-a"]'),
    ).toBeVisible();
  };
  await setTheme("light");
  await desktop();
  const select = page.locator(".desktop-browser-toolbar .select-start");
  await select.click();
  await auditWhile(expectSelectionDisabled);
  await narrow();
  await auditWhile(expectSelectionDisabled);
  await setTheme("dark");
  await auditWhile(expectSelectionDisabled);
  await desktop();
  await auditWhile(expectSelectionDisabled);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(searchBox(page)).toBeEnabled();
});
