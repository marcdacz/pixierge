import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MediaBrowserSession } from "./browser";

// PX-03-T02: the shipped durable-library session driven through the real
// bridge, with the host stubbed at the IPC boundary only. Folders are named by
// catalog id everywhere; names repeat across branches and levels are paged.

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
const SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e61";
const ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e64";
const EVENTS = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e70";
const TRIPS = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e71";
const YEAR = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e80";
const EMPTY = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e81";
const HIGHLIGHTS = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e90";
const ORIGINALS_IN_EVENTS = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e91";
const ORIGINALS_AT_ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e92";

type FolderRecord = {
  id: string;
  parentId: string | null;
  name: string;
  relativePath: string;
  depth: number;
  childFolderCount: number;
  itemCount: number;
  descendantItemCount: number;
};

const folder = (
  id: string,
  parentId: string,
  name: string,
  overrides: Partial<FolderRecord> = {},
): FolderRecord => ({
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

const item = (id: string, folderId: string, name: string) => ({
  id,
  folderId,
  name,
  extension: "png",
  byteSize: 68,
  modifiedAt: "2026-12-12T00:00:00Z",
});

// Root level spans two pages, so "Load more" is the only way to reach the
// second Originals branch.
const pages: Record<string, FolderRecord[][]> = {
  [SOURCE]: [
    [
      folder(EVENTS, ROOT, "Events", {
        childFolderCount: 2,
        descendantItemCount: 975,
      }),
      folder(TRIPS, ROOT, "Trips", { descendantItemCount: 30 }),
    ],
    [folder(ORIGINALS_AT_ROOT, ROOT, "Originals", { descendantItemCount: 12 })],
  ],
  [EVENTS]: [
    [
      folder(YEAR, EVENTS, "2024", {
        childFolderCount: 1,
        descendantItemCount: 3,
      }),
      folder(EMPTY, EVENTS, "Empty"),
    ],
  ],
  [YEAR]: [
    [
      folder(HIGHLIGHTS, YEAR, "Highlights", {
        childFolderCount: 1,
        descendantItemCount: 1,
      }),
    ],
  ],
  [HIGHLIGHTS]: [
    [
      folder(ORIGINALS_IN_EVENTS, HIGHLIGHTS, "Originals", {
        itemCount: 1,
        descendantItemCount: 1,
      }),
    ],
  ],
};

const items: Record<string, ReturnType<typeof item>[]> = {
  [ROOT]: [item("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d6001", ROOT, "root.png")],
  [YEAR]: [
    item("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d6002", YEAR, "jan.png"),
    item("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d6003", YEAR, "feb.png"),
  ],
  [ORIGINALS_IN_EVENTS]: [
    item(
      "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d6004",
      ORIGINALS_IN_EVENTS,
      "best.png",
    ),
  ],
  [ORIGINALS_AT_ROOT]: [
    item("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d6005", ORIGINALS_AT_ROOT, "scan.png"),
  ],
};

const host = {
  calls: [] as Array<{ command: string; args?: Record<string, unknown> }>,
  childrenErrors: {} as Record<
    string,
    { code: string; message: string } | null
  >,
  childrenFailure: null as { code: string; message: string } | null,
};

let nextCallback = 1;
const callbacks = new Map<number, (event: unknown) => void>();
const listeners = new Map<string, (event: unknown) => void>();

const started = {
  event: "scan.started" as const,
  jobId: "job-1",
  sourceId: SOURCE,
  runId: "run-1",
  batchSize: 100,
  phase: "discovery" as const,
  batch: 0,
  foldersSeen: 0,
  itemsSeen: 0,
  itemsAdded: 0,
  batchFolders: 0,
  batchItems: 0,
};

async function invoke(
  command: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  host.calls.push({ command, args });
  if (command === "plugin:event|listen") {
    const handler = callbacks.get(args.handler as number);
    if (handler) listeners.set(args.event as string, handler);
    return 1;
  }
  if (command === "plugin:event|unlisten") {
    listeners.delete(args.event as string);
    return null;
  }
  switch (command) {
    case "catalog_status":
      return {
        status: "ok",
        store: { state: "ready", schemaVersion: 1 },
        capabilities: { fileActions: false, multipleRoots: true },
        roots: [
          {
            sourceId: SOURCE,
            displayName: "Pictures",
            rootFolderId: ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 3,
            itemCount: 1025,
            lastScan: null,
          },
        ],
      };
    case "list_folders": {
      const parentId = (args.parentId as string | null) ?? null;
      if (parentId && host.childrenErrors[parentId])
        throw host.childrenErrors[parentId];
      if (parentId && host.childrenFailure) throw host.childrenFailure;
      const key = parentId === ROOT ? SOURCE : (parentId ?? SOURCE);
      const level = pages[key];
      if (!level) return { folders: [], nextCursor: null, revision: 1 };
      const index = args.cursor
        ? Number(String(args.cursor).split(":").pop()) + 1
        : 0;
      return {
        folders: level[index] ?? [],
        nextCursor: index + 1 < level.length ? `${key}:${index}` : null,
        revision: 1,
      };
    }
    case "list_items": {
      const rows = items[args.folderId as string] ?? [];
      return {
        items: rows,
        nextCursor: null,
        totalItems: rows.length,
        revision: 1,
      };
    }
    case "read_preview":
      return new ArrayBuffer(8);
    default:
      throw {
        code: "INVALID_REQUEST",
        message: `unexpected command ${command}`,
        retryable: false,
      };
  }
}

beforeEach(() => {
  host.calls = [];
  host.childrenErrors = {};
  host.childrenFailure = null;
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
const popupTree = () =>
  screen.getByRole("navigation", { name: "Choose folder" });
const grid = () => screen.getByRole("main");

async function openRootTree() {
  await waitFor(() =>
    expect(
      within(sidebar()).getByRole("button", { name: "Pictures 1,025" }),
    ).toBeTruthy(),
  );
}

describe("real catalog folder navigation", () => {
  it("MediaBrowserSession_RootTreeOpened_NamesRootByCatalogIdAndShowsCatalogCounts", async () => {
    renderCatalog();
    await openRootTree();
    const root = within(sidebar()).getByRole("button", {
      name: "Pictures 1,025",
    });
    expect(root.getAttribute("aria-current")).toBe("page");
    expect(
      within(sidebar()).getByRole("button", { name: "Events 975" }),
    ).toBeTruthy();
    // The fixture id is never used as a folder or a read target.
    expect(document.body.innerHTML).not.toContain(">field<");
    expect(
      host.calls
        .filter((call) => call.command === "list_items")
        .every((call) => call.args?.folderId !== "field"),
    ).toBe(true);
    // Titles come from the selected catalog folder; the toolbar counts the
    // rows on this folder's own page while the tree reports the catalog's
    // descendant total for the same record.
    expect(screen.getByRole("heading", { name: "Pictures" })).toBeTruthy();
    expect(screen.getAllByText("1 image").length).toBeGreaterThan(0);
  });

  it("MediaBrowserSession_SelectingFolderByCatalogId_SwitchesScopeTitleCountsAndGrid", async () => {
    renderCatalog();
    await openRootTree();
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    await waitFor(() =>
      expect(
        within(sidebar()).getByRole("button", { name: "2024 3" }),
      ).toBeTruthy(),
    );
    fireEvent.click(within(sidebar()).getByRole("button", { name: "2024 3" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open jan.png" })).toBeTruthy(),
    );
    expect(screen.getByRole("heading", { name: "2024" })).toBeTruthy();
    expect(screen.getAllByText("2 images").length).toBeGreaterThan(0);
    expect(
      within(sidebar())
        .getByRole("button", { name: "2024 3" })
        .getAttribute("aria-current"),
    ).toBe("page");
    // The breadcrumb trail is the loaded chain, named by catalog records.
    const trail = screen.getByRole("navigation", { name: "Folder path" });
    expect(within(trail).getByText("2024").getAttribute("aria-current")).toBe(
      "page",
    );
    expect(
      within(trail).getByRole("button", { name: "Pictures" }),
    ).toBeTruthy();
    expect(
      host.calls.some(
        (call) => call.command === "list_items" && call.args?.folderId === YEAR,
      ),
    ).toBe(true);

    // The brand returns to the catalog root id, not a fixture name.
    fireEvent.click(screen.getByRole("link", { name: "Pixierge home" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open root.png" }),
      ).toBeTruthy(),
    );
    expect(
      host.calls.filter((call) => call.command === "list_items").at(-1)?.args
        ?.folderId,
    ).toBe(ROOT);
  });

  it("MediaBrowserSession_SelectingRepeatedFolderNameById_ResolvesToDistinctBranchRecord", async () => {
    renderCatalog();
    await openRootTree();
    // Reach the second page of the root level, then expand into the branch
    // whose leaf reuses the "Originals" name.
    fireEvent.click(
      within(sidebar()).getByRole("button", {
        name: "Load more folders in Pictures",
      }),
    );
    await waitFor(() =>
      expect(
        within(sidebar()).getByRole("button", { name: "Originals 12" }),
      ).toBeTruthy(),
    );
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    fireEvent.click(
      await waitFor(() =>
        within(sidebar()).getByRole("button", { name: "Expand 2024" }),
      ),
    );
    fireEvent.click(
      await waitFor(() =>
        within(sidebar()).getByRole("button", { name: "Expand Highlights" }),
      ),
    );
    const repeated = await waitFor(() =>
      within(sidebar()).getByRole("button", { name: "Originals 1" }),
    );
    expect(repeated.getAttribute("aria-current")).toBeNull();
    fireEvent.click(repeated);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open best.png" }),
      ).toBeTruthy(),
    );
    expect(
      within(sidebar())
        .getByRole("button", { name: "Originals 1" })
        .getAttribute("aria-current"),
    ).toBe("page");
    // The other same-named branch is still a distinct, unselected record.
    expect(
      within(sidebar())
        .getByRole("button", { name: "Originals 12" })
        .getAttribute("aria-current"),
    ).toBeNull();
    expect(
      host.calls.some(
        (call) =>
          call.command === "list_items" &&
          call.args?.folderId === ORIGINALS_IN_EVENTS,
      ),
    ).toBe(true);
    expect(
      host.calls.some(
        (call) =>
          call.command === "list_items" &&
          call.args?.folderId === ORIGINALS_AT_ROOT,
      ),
    ).toBe(false);
  });

  it("MediaBrowserSession_SharingExpansionBetweenSidebarAndPopup_KeepsSingleExpansionSet", async () => {
    renderCatalog();
    await openRootTree();
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    await waitFor(() =>
      expect(
        within(sidebar()).getByRole("button", { name: "2024 3" }),
      ).toBeTruthy(),
    );

    const trigger = screen.getByRole("button", { name: /^Switch folder:/ });
    fireEvent.click(trigger);
    // The compact surface opens on the same branches, without re-reading the
    // level: the sidebar already holds that page.
    const popup = popupTree();
    expect(
      within(popup).getByRole("button", { name: "Expand 2024" }),
    ).toBeTruthy();
    expect(
      within(popup)
        .getByRole("button", { name: "Collapse Events" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    const readsBefore = host.calls.filter(
      (call) => call.command === "list_folders",
    ).length;

    fireEvent.keyDown(popup, { key: "Escape" });
    expect(
      screen.queryByRole("navigation", { name: "Choose folder" }),
    ).toBeNull();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(
      within(popupTree()).getByRole("button", { name: "2024 3" }),
    ).toBeTruthy();
    expect(
      host.calls.filter((call) => call.command === "list_folders").length,
    ).toBe(readsBefore);

    // A collapse made in the popup is the same set the sidebar renders.
    fireEvent.click(
      within(popupTree()).getByRole("button", { name: "Collapse Events" }),
    );
    fireEvent.keyDown(popupTree(), { key: "Escape" });
    expect(
      within(sidebar())
        .getByRole("button", { name: "Expand Events" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(sidebar()).queryByRole("button", { name: "2024 3" }),
    ).toBeNull();
  });

  it("MediaBrowserSession_CollapsingBranchesAcrossPopupRemountAndPageArrival_KeepsCollapseDeliberate", async () => {
    renderCatalog();
    await openRootTree();
    // A branch the user closed by hand while the root is selected.
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    await waitFor(() =>
      expect(
        within(sidebar()).getByRole("button", { name: "2024 3" }),
      ).toBeTruthy(),
    );
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Collapse Events" }),
    );
    expect(
      within(sidebar()).queryByRole("button", { name: "2024 3" }),
    ).toBeNull();

    const trigger = screen.getByRole("button", { name: /^Switch folder:/ });
    fireEvent.click(trigger);
    // The popup can collapse the root itself; dismissing and reopening the
    // popup must not seed it (or any ancestor) open again.
    fireEvent.click(
      within(popupTree()).getByRole("button", { name: "Collapse Pictures" }),
    );
    fireEvent.keyDown(popupTree(), { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    expect(
      within(popupTree())
        .getByRole("button", { name: "Expand Pictures" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(popupTree()).queryByRole("button", { name: "Events 975" }),
    ).toBeNull();

    // Opening the root again leaves the manually collapsed child closed, and
    // a page arrival for the same level does not reopen either branch.
    fireEvent.click(
      within(popupTree()).getByRole("button", { name: "Expand Pictures" }),
    );
    expect(
      within(popupTree()).queryByRole("button", { name: "2024 3" }),
    ).toBeNull();
    fireEvent.click(
      within(popupTree()).getByRole("button", {
        name: "Load more folders in Pictures",
      }),
    );
    await waitFor(() =>
      expect(
        within(popupTree()).getByRole("button", { name: "Originals 12" }),
      ).toBeTruthy(),
    );
    expect(
      within(popupTree())
        .getByRole("button", { name: "Expand Events" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(
      within(popupTree()).queryByRole("button", { name: "2024 3" }),
    ).toBeNull();
  });

  it("MediaBrowserSession_UsingCompactMediaAction_ReturnsToCatalogRoot", async () => {
    renderCatalog();
    await openRootTree();
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    fireEvent.click(
      await waitFor(() =>
        within(sidebar()).getByRole("button", { name: "2024 3" }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open jan.png" })).toBeTruthy(),
    );
    const trigger = screen.getByRole("button", { name: "Switch folder: 2024" });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "Media" }));
    // The compact action names the resolved catalog root, not the retired
    // fixture id, and the grid it restores is the root's own page.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Open root.png" }),
      ).toBeTruthy(),
    );
    expect(
      host.calls.filter((call) => call.command === "list_items").at(-1)?.args
        ?.folderId,
    ).toBe(ROOT);
    expect(
      host.calls
        .filter((call) => call.command === "list_items")
        .every((call) => call.args?.folderId !== "field"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "Switch folder: Pictures" }),
    ).toBeTruthy();
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Switch folder: Pictures" }),
    );
  });

  it("MediaBrowserSession_JumpingViaSubfolderStrip_ShowsSelectedBranchInTree", async () => {
    renderCatalog();
    await openRootTree();
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Expand Events" }),
    );
    fireEvent.click(
      await waitFor(() =>
        within(sidebar()).getByRole("button", { name: "2024 3" }),
      ),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Open jan.png" })).toBeTruthy(),
    );
    // Collapsing the branch hides the current row; the subfolder tile must
    // bring it back into view rather than leaving the scope unrepresented.
    fireEvent.click(
      within(sidebar()).getByRole("button", { name: "Collapse Events" }),
    );
    expect(
      within(sidebar()).queryByRole("button", { name: "2024 3" }),
    ).toBeNull();
    const strip = screen.getByRole("group", { name: "Subfolders in 2024" });
    fireEvent.click(
      await within(strip).findByRole("button", { name: /^Highlights/ }),
    );
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Highlights" })).toBeTruthy(),
    );
    // The selection opened its ancestor chain again, so the current row is
    // represented in the tree rather than hidden behind a collapsed branch.
    await waitFor(() =>
      expect(
        within(sidebar())
          .getByRole("button", { name: "Highlights 1" })
          .getAttribute("aria-current"),
      ).toBe("page"),
    );
    expect(
      within(sidebar()).getByRole("button", { name: "Events 975" }),
    ).toBeTruthy();
    expect(
      within(sidebar()).getByRole("button", { name: "2024 3" }),
    ).toBeTruthy();
  });

  it("MediaBrowserSession_ActiveSelectionMode_ProtectsScopeAndKeepsTreeReachable", async () => {
    renderCatalog();
    await openRootTree();
    fireEvent.click(screen.getByRole("button", { name: "Select images" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /selected$/ })).toBeTruthy(),
    );
    const events = within(sidebar()).getByRole("button", {
      name: "Events 975",
    }) as HTMLButtonElement;
    const root = within(sidebar()).getByRole("button", {
      name: "Pictures 1,025",
    }) as HTMLButtonElement;
    expect(events.disabled).toBe(true);
    expect(root.disabled).toBe(true);
    const readsBefore = host.calls.filter(
      (call) => call.command === "list_items",
    ).length;
    // Pointer or keyboard activation cannot change the scope mid-selection.
    fireEvent.click(root);
    fireEvent.click(screen.getByRole("link", { name: "Pixierge home" }));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: /selected$/ })).toBeTruthy(),
    );
    expect(
      host.calls.filter((call) => call.command === "list_items"),
    ).toHaveLength(readsBefore);
    expect(screen.queryByRole("heading", { name: "Events" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("heading", { name: /selected$/ }), {
      key: "Escape",
    });
    await waitFor(() =>
      expect(screen.queryByRole("heading", { name: /selected$/ })).toBeNull(),
    );
    expect(
      (
        within(sidebar()).getByRole("button", {
          name: "Events 975",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(false);
  });

  it("MediaBrowserSession_SelectingDeepFolderRow_BringsRowIntoView", async () => {
    const scrolled: string[] = [];
    Element.prototype.scrollIntoView = function scrollIntoView() {
      scrolled.push((this as HTMLElement).className);
    };
    try {
      renderCatalog();
      await openRootTree();
      fireEvent.click(
        within(sidebar()).getByRole("button", { name: "Expand Events" }),
      );
      fireEvent.click(
        await waitFor(() =>
          within(sidebar()).getByRole("button", { name: "Expand 2024" }),
        ),
      );
      fireEvent.click(
        await waitFor(() =>
          within(sidebar()).getByRole("button", { name: "Expand Highlights" }),
        ),
      );
      fireEvent.click(
        await waitFor(() =>
          within(sidebar()).getByRole("button", { name: "Originals 1" }),
        ),
      );
      await waitFor(() =>
        expect(
          scrolled.some((name) => name.includes("folder-tree-row is-current")),
        ).toBe(true),
      );
    } finally {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
  });
});
