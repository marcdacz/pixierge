/**
 * PX-03-S01 prototype-only mock catalog.
 *
 * This is NOT an agreed IPC contract and performs no SQLite or filesystem work.
 * Shapes here are illustrative proposals for review; PX-03-T01 owns the real
 * command/cursor/schema contract after PX-03-S01 approval.
 */
import { descendantFolderIds } from "@baseline/model";

export type CatalogFolder = {
  id: string;
  parentId?: string;
  name: string;
  path: string;
  /** Images stored directly in this folder. */
  directImageCount: number;
  /** Images in this folder and every loaded descendant. */
  descendantImageCount: number;
};

export type CatalogItem = {
  id: string;
  folderId: string;
  name: string;
  width: number;
  height: number;
};

export type CatalogPage = {
  items: CatalogItem[];
  /** Total direct images, or total filename matches for a subtree search. */
  total: number;
  nextCursor: string | null;
  revision: string;
  scope: "folder" | "subtree-search";
};

export type CatalogErrorCode =
  | "folder_unavailable"
  | "page_failed"
  | "invalid_cursor"
  | "empty_query";

export type CatalogErrorShape = {
  code: CatalogErrorCode;
  message: string;
  retryable: boolean;
};

export class CatalogQueryError extends Error {
  readonly code: CatalogErrorCode;
  readonly retryable: boolean;
  constructor(shape: CatalogErrorShape) {
    super(shape.message);
    this.name = "CatalogQueryError";
    this.code = shape.code;
    this.retryable = shape.retryable;
  }
}

export type FolderPageRequest = {
  folderId: string;
  cursor?: string | null;
  limit?: number;
};

export type SearchPageRequest = FolderPageRequest & {
  query: string;
};

export type MockCatalogOptions = {
  latencyMs?: number;
  pageSize?: number;
  failFirstLoad?: boolean;
  failFirstPage?: boolean;
};

type FolderSpec = { id: string; parentId?: string; name: string };

const folderSpecs: FolderSpec[] = [
  { id: "field", name: "Field notes" },
  { id: "alpine", parentId: "field", name: "Alpine" },
  { id: "alpine-2026", parentId: "alpine", name: "2026" },
  {
    id: "alpine-long",
    parentId: "alpine",
    name: "2026 December expedition selects — Alps_GlacierRidgeNorthFace_PanoramaOriginals_DSC0001-2048",
  },
  { id: "alpine-jan", parentId: "alpine", name: "January" },
  { id: "alpine-feb", parentId: "alpine", name: "February" },
  { id: "alpine-mar", parentId: "alpine", name: "March" },
  { id: "alpine-apr", parentId: "alpine", name: "April" },
  { id: "alpine-may", parentId: "alpine", name: "May" },
  { id: "alpine-jun", parentId: "alpine", name: "June" },
  { id: "alpine-jul", parentId: "alpine", name: "July" },
  { id: "alpine-aug", parentId: "alpine", name: "August — late summer expedition selects with a longer folder name" },
  { id: "alpine-december", parentId: "alpine-2026", name: "December" },
  { id: "alpine-camp", parentId: "alpine-december", name: "Camp" },
  { id: "alpine-ridge", parentId: "alpine-camp", name: "North ridge" },
  { id: "alpine-day1", parentId: "alpine-ridge", name: "Day 1" },
  { id: "alpine-originals", parentId: "alpine-day1", name: "Originals" },
  { id: "coast", parentId: "field", name: "Coast" },
  { id: "coast-tideline", parentId: "coast", name: "Tideline" },
  { id: "coast-originals", parentId: "coast-tideline", name: "Originals" },
  { id: "archive", parentId: "field", name: "Archive" },
];

const namesByFolder: Record<string, string[]> = {
  "alpine-long": [
    "Ridge expedition.jpg",
    "Ridge expedition — GlacierRidgeNorthFacePanoramaOriginals_DSC0001-2048_ExposureBracket_Original.jpg",
  ],
  field: ["Contact sheet 01.jpg", "Index card.jpg", "Route plan.jpg"],
  alpine: [
    "ALPINE sunrise.jpg",
    "Alpine sunrise.jpg",
    "Café terrace.jpg",
    "Map table.jpg",
    "Passport stamps.jpg",
    "Trip notes.jpg",
  ],
  "alpine-2026": ["Year cover.jpg", "December plan.jpg"],
  "alpine-camp": [
    "Camp stove.jpg",
    "Dinner tent.jpg",
    "Headlamps.jpg",
    "Morning frost.jpg",
    "Packing 01.jpg",
    "Packing 02.jpg",
    "Tent 01.jpg",
    "Tent 02.jpg",
    "Water filter.jpg",
  ],
  "alpine-ridge": [
    "Cairn 01.jpg",
    "Cairn 02.jpg",
    "Cloud bank.jpg",
    "Ice axe.jpg",
    "North face.jpg",
    "Ridge shadow.jpg",
    "Ridge shadow 02.jpg",
    "Rope team.jpg",
    "Scree slope.jpg",
    "Snow bridge.jpg",
    "Still water 01.jpg",
    "Whiteout.jpg",
  ],
  "alpine-day1": [
    ...Array.from(
      { length: 8 },
      (_, i) => `Golden hour ${String(i + 1).padStart(2, "0")}.jpg`,
    ),
    "Breakfast hut.jpg",
    "Cable car queue.jpg",
    "First snow.jpg",
    "Marmot.jpg",
    "Pack down.jpg",
    "Ridge traverse 01.jpg",
    "Ridge traverse 02.jpg",
    "Shelter.jpg",
    "Summit sign.jpg",
    "Track marker.jpg",
  ],
  "alpine-originals": [
    ...Array.from(
      { length: 24 },
      (_, i) => `Golden hour ${String(i + 1).padStart(2, "0")}.jpg`,
    ),
    ...Array.from(
      { length: 8 },
      (_, i) => `Alpine sunrise ${String(i + 1).padStart(2, "0")}.jpg`,
    ),
    "Café terrace.jpg",
    "Cable car.jpg",
    "Glacier melt.jpg",
    "Granite face.jpg",
    "Head torch.jpg",
    "Late light.jpg",
    "North ridge pano.jpg",
    "Packhorse trail.jpg",
    "Ridge dawn.jpg",
    "Snowline.jpg",
    "Summit cairn.jpg",
    "Tarn reflection.jpg",
    "Valley haze.jpg",
    "Wildflowers.jpg",
  ],
  coast: ["Café terrace.jpg", "Ferry ticket.jpg", "Harbour lights.jpg", "Tide chart.jpg"],
  "coast-tideline": [
    ...Array.from(
      { length: 20 },
      (_, i) => `Golden hour ${String(i + 1).padStart(2, "0")}.jpg`,
    ),
    "Still water 01.jpg",
    "Still water 02.jpg",
    "Still water 03.jpg",
    "Still water 04.jpg",
    "Still water 05.jpg",
    "Tideline 01.jpg",
    "Tideline 02.jpg",
    "Tideline 03.jpg",
    "Tideline 04.jpg",
    "Rock pools.jpg",
    "Salt spray.jpg",
    "Dune grass 01.jpg",
    "Dune grass 02.jpg",
    "Harbour wall.jpg",
  ],
  "coast-originals": Array.from(
    { length: 26 },
    (_, i) => `Archive ${String(i + 1).padStart(2, "0")}.jpg`,
  ),
  archive: [],
};

const revision = "rev-2026-12-12.1";

function slug(value: string) {
  return value
    .toLocaleLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function buildCatalog() {
  const items: CatalogItem[] = [];
  for (const spec of folderSpecs) {
    for (const [index, name] of (namesByFolder[spec.id] ?? []).entries()) {
      items.push({
        id: `itm_${spec.id}_${String(index + 1).padStart(3, "0")}_${slug(name)}`,
        folderId: spec.id,
        name,
        width: index % 3 === 0 ? 1600 : 2400,
        height: index % 3 === 0 ? 2400 : 1600,
      });
    }
  }

  const byId = new Map<string, CatalogFolder>();
  for (const spec of folderSpecs) {
    const parent = spec.parentId ? byId.get(spec.parentId) : undefined;
    byId.set(spec.id, {
      ...spec,
      path: parent ? `${parent.path} / ${spec.name}` : `Media / ${spec.name}`,
      directImageCount: items.filter((item) => item.folderId === spec.id).length,
      descendantImageCount: 0,
    });
  }

  for (const folder of byId.values()) {
    const subtree = descendantFolderIds(
      [...byId.values()].map((entry) => ({
        ...entry,
        count: entry.directImageCount,
      })),
      folder.id,
    );
    folder.descendantImageCount = items.filter((item) =>
      subtree.has(item.folderId),
    ).length;
  }

  return { folders: [...byId.values()], items };
}

export const catalogFixture = buildCatalog();

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("Cancelled", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("Cancelled", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
  });
}

function sortItems(a: CatalogItem, b: CatalogItem) {
  return (
    a.name.localeCompare(b.name, "en", { sensitivity: "base" }) ||
    a.id.localeCompare(b.id)
  );
}

function pageOf(
  candidates: CatalogItem[],
  scope: CatalogPage["scope"],
  cursor: string | null | undefined,
  limit: number,
): CatalogPage {
  const start = cursor ? Number(cursor) : 0;
  if (!Number.isInteger(start) || start < 0 || start > candidates.length) {
    throw new CatalogQueryError({
      code: "invalid_cursor",
      message: "These results changed. Refresh this folder and try again.",
      retryable: true,
    });
  }
  const end = Math.min(candidates.length, start + limit);
  return {
    items: candidates.slice(start, end),
    total: candidates.length,
    nextCursor: end < candidates.length ? String(end) : null,
    revision,
    scope,
  };
}

export function createMockCatalog(options: MockCatalogOptions = {}) {
  const latencyMs = options.latencyMs ?? 320;
  const pageSize = options.pageSize ?? 24;
  let loadFailures = options.failFirstLoad ? 1 : 0;
  let pageFailures = options.failFirstPage ? 1 : 0;

  function folder(folderId: string) {
    const match = catalogFixture.folders.find((entry) => entry.id === folderId);
    if (!match) {
      throw new CatalogQueryError({
        code: "folder_unavailable",
        message:
          "This folder is unavailable. It may have moved or its permissions may have changed.",
        retryable: true,
      });
    }
    return match;
  }

  return {
    folders: catalogFixture.folders,
    items: catalogFixture.items,
    pageSize,
    getFolder(folderId: string) {
      return catalogFixture.folders.find((entry) => entry.id === folderId);
    },
    async browseFolder(
      request: FolderPageRequest,
      signal: AbortSignal,
    ): Promise<CatalogPage> {
      await delay(latencyMs, signal);
      if (!request.cursor && loadFailures > 0) {
        loadFailures -= 1;
        throw new CatalogQueryError({
          code: "folder_unavailable",
          message:
            "This folder could not be read. Check its permissions or choose another folder.",
          retryable: true,
        });
      }
      if (request.cursor && pageFailures > 0) {
        pageFailures -= 1;
        throw new CatalogQueryError({
          code: "page_failed",
          message: "Couldn’t load the next page.",
          retryable: true,
        });
      }
      const target = folder(request.folderId);
      const candidates = catalogFixture.items
        .filter((item) => item.folderId === target.id)
        .sort(sortItems);
      return pageOf(
        candidates,
        "folder",
        request.cursor,
        request.limit ?? pageSize,
      );
    },
    async searchFolder(
      request: SearchPageRequest,
      signal: AbortSignal,
    ): Promise<CatalogPage> {
      const query = request.query.trim().normalize("NFC").toLowerCase();
      const folderClause = /^folder:"([^"]+)"(?:\s+|$)/.exec(query);
      const pattern = folderClause?.[1]?.split("/").map((segment) =>
        new RegExp("^" + segment.split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(".*") + "$", "u"),
      );
      const filename = folderClause ? query.slice(folderClause[0].length).trim() : query;
      if (!query) {
        throw new CatalogQueryError({
          code: "empty_query",
          message: "Enter a filename to search this folder and its subfolders.",
          retryable: false,
        });
      }
      await delay(latencyMs, signal);
      if (!request.cursor && loadFailures > 0) {
        loadFailures -= 1;
        throw new CatalogQueryError({
          code: "folder_unavailable",
          message:
            "This folder could not be searched. Check its permissions or choose another folder.",
          retryable: true,
        });
      }
      if (request.cursor && pageFailures > 0) {
        pageFailures -= 1;
        throw new CatalogQueryError({
          code: "page_failed",
          message: "Couldn’t load the next results.",
          retryable: true,
        });
      }
      const target = folder(request.folderId);
      const subtree = descendantFolderIds(
        catalogFixture.folders.map((entry) => ({
          ...entry,
          count: entry.directImageCount,
        })),
        target.id,
      );
      const scopedFolders = pattern && new Set(catalogFixture.folders
        .filter((entry) => {
          const segments = entry.path.split(" / ").slice(2);
          return pattern.every((segment, index) =>
            index < segments.length && segment.test(segments[index].normalize("NFC").toLowerCase()),
          );
        })
        .map((entry) => entry.id));
      const candidates = catalogFixture.items
        .filter(
          (item) =>
            subtree.has(item.folderId) &&
            (!scopedFolders || scopedFolders.has(item.folderId)) &&
            item.name.normalize("NFC").toLowerCase().includes(filename),
        )
        .sort(sortItems);
      return pageOf(
        candidates,
        "subtree-search",
        request.cursor,
        request.limit ?? pageSize,
      );
    },
  };
}

export type MockCatalog = ReturnType<typeof createMockCatalog>;
