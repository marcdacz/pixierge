import { test, expect, type Page } from "@playwright/test";
import { checkAccessibility } from "./accessibility";

// Durable-library flow with the host stubbed at the IPC boundary only:
// `window.__TAURI_INTERNALS__` answers the approved command payloads and the
// event channels. The real bridge, registry, session hook and UI run unchanged.

const TOKEN = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5e60";
const APP =
  process.env.PX_APP_URL ??
  `http://127.0.0.1:${process.env.PX_APP_PORT ?? "5174"}/`;

async function installHost(page: Page) {
  await page.addInitScript(
    ({ token }) => {
      const png = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (character) => character.charCodeAt(0),
      ).buffer;

      const rootA = {
        sourceId: "source-a",
        displayName: "Pictures",
        rootFolderId: "root-a",
        availability: "available",
        scanState: "interrupted",
        revision: 2,
        folderCount: 0,
        itemCount: 2,
        lastScan: null,
      };
      const rootB = {
        sourceId: "source-b",
        displayName: "Scans",
        rootFolderId: "root-b",
        availability: "available",
        scanState: "completed",
        revision: 1,
        folderCount: 0,
        itemCount: 1,
        lastScan: null,
      };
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
      // One real 1x1 PNG so the viewer's original-byte path can decode.
      const PREVIEW_PNG = Uint8Array.from(
        atob(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        ),
        (char) => char.charCodeAt(0),
      );

      const state = {
        roots: [rootA, rootB],
        folders: {} as Record<string, unknown[]>,
        // Child pages keyed by parent folder id; only requested pages load.
        children: {} as Record<string, unknown[]>,
        folderPages: {} as Record<string, unknown[][]>,
        items: {
          "root-a": [
            item("item-a1", "root-a", "one.png"),
            item("item-a2", "root-a", "two.png"),
          ],
          "root-b": [item("item-b1", "root-b", "scan.png")],
          "root-c": [item("item-c1", "root-c", "trip.png")],
        } as Record<string, unknown[]>,
        nextAdd: "registered",
        lastJobId: null as string | null,
        jobs: new Map<string, { sourceId: string; cancelled: boolean }>(),
      };

      const listeners = new Map<string, (event: unknown) => void>();
      const callbacks = new Map<number, (event: unknown) => void>();
      let nextCallback = 1;
      let nextJob = 1;

      const emit = (channel: string, payload: unknown) => {
        listeners.get(channel)?.({ event: channel, id: 1, payload });
      };
      const envelope = (
        seq: number,
        jobId: string,
        sourceId: string,
        body: Record<string, unknown>,
      ) => ({ jobId, sourceId, runId: "run-" + jobId, seq, ...body });
      const started = (jobId: string, sourceId: string) => ({
        event: "scan.started",
        jobId,
        sourceId,
        runId: "run-" + jobId,
        batchSize: 100,
        phase: "discovery",
        batch: 0,
        foldersSeen: 0,
        itemsSeen: 0,
        itemsAdded: 0,
        batchFolders: 0,
        batchItems: 0,
      });
      const finish = (
        jobId: string,
        sourceId: string,
        stateName: string,
        itemsAdded: number,
        seq: number,
        diagnostics?: Record<string, number>,
      ) =>
        emit(
          "scan:finished",
          envelope(seq, jobId, sourceId, {
            outcome: {
              state: stateName,
              jobId,
              sourceId,
              runId: "run-" + jobId,
              reason: stateName === "cancelled" ? "cancelled" : undefined,
              errorCode:
                stateName === "cancelled" ? "SCAN_CANCELLED" : undefined,
              foldersSeen: 1,
              itemsSeen: itemsAdded,
              itemsAdded,
              skipped: 0,
              batchesCommitted: 1,
              partialReasons: [],
              revision: 3,
              startedAt: "",
              finishedAt: "",
              diagnostics: diagnostics ?? {},
            },
          }),
        );

      const invoke = async (
        command: string,
        args: Record<string, any> = {},
      ) => {
        if (command === "plugin:event|listen") {
          const handler = callbacks.get(args.handler);
          if (handler) listeners.set(args.event, handler);
          return 1;
        }
        if (command === "plugin:event|unlisten") {
          listeners.delete(args.event);
          return null;
        }
        switch (command) {
          case "catalog_status":
            if (
              new URL(location.href).searchParams.get("pxfixture") === "newer"
            ) {
              return {
                status: "recoveryRequired",
                store: { state: "versionUnsupported", schemaVersion: 2 },
                capabilities: {
                  fileActions: false,
                  multipleRoots: true,
                  rebuildAllowed: false,
                },
                roots: [],
              };
            }
            if (
              new URL(location.href).searchParams.get("pxfixture") ===
              "store-unavailable"
            ) {
              return {
                status: "unavailable",
                store: {
                  state: "unavailable",
                  detail:
                    "Pixierge could not create its application data directory: Permission denied. Check its permissions and reopen Pixierge.",
                },
                capabilities: { fileActions: false, multipleRoots: true },
                roots: [],
              };
            }
            return {
              status: "ok",
              store: { state: "ready", schemaVersion: 1 },
              capabilities: { fileActions: false, multipleRoots: true },
              roots: state.roots,
            };
          case "list_folders": {
            const parentId = args.parentId ?? null;
            // Paged fixture: cursor `${key}:${index}` walks one level only.
            const pagedKey = parentId ?? String(args.sourceId);
            const paged = state.folderPages[pagedKey];
            if (paged) {
              const index = args.cursor
                ? Number(String(args.cursor).split(":").pop()) + 1
                : 0;
              return {
                folders: paged[index] ?? [],
                nextCursor:
                  index + 1 < paged.length ? `${pagedKey}:${index}` : null,
                revision: 1,
              };
            }
            // The engine returns the root folder's children for a null parent.
            const root = state.roots.find(
              (entry: any) => entry.sourceId === args.sourceId,
            );
            const key =
              parentId ??
              root?.rootFolderId ??
              `root-${String(args.sourceId).replace(/^source-/, "")}`;
            return {
              folders:
                state.children[key] ?? state.folders[args.sourceId] ?? [],
              nextCursor: null,
              revision: 1,
            };
          }
          case "read_preview": {
            const itemId = String(args.itemId);
            if (itemId.includes("gone")) {
              throw {
                code: "SOURCE_UNAVAILABLE",
                message: "The file is no longer available.",
                retryable: false,
              };
            }
            return PREVIEW_PNG.buffer;
          }
          case "list_items": {
            const items = state.items[args.folderId] ?? [];
            return {
              items,
              nextCursor: null,
              totalItems: items.length,
              revision: 1,
            };
          }
          case "add_library":
            if (state.nextAdd === "cancelled") return { status: "cancelled" };
            if (state.nextAdd === "overlap") {
              throw {
                code: "SOURCE_OVERLAPS",
                message:
                  'This folder overlaps "Pictures". Choose a different folder.',
                retryable: false,
                conflict: {
                  sourceId: "source-a",
                  displayName: "Pictures",
                  relation: "contains",
                },
              };
            }
            if (state.nextAdd === "denied") {
              throw {
                code: "ACCESS_DENIED",
                message:
                  "This folder cannot be accessed. Check permissions and try again.",
                retryable: true,
              };
            }
            if (state.nextAdd === "growing") {
              state.roots = [
                ...state.roots,
                {
                  sourceId: "source-g",
                  displayName: "Grow",
                  rootFolderId: "root-g",
                  availability: "available",
                  scanState: "idle",
                  revision: 1,
                  folderCount: 0,
                  itemCount: 0,
                  lastScan: null,
                },
              ];
              return {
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
              };
            }
            if (state.nextAdd === "scan-error") {
              state.roots = [
                ...state.roots,
                {
                  sourceId: "source-e",
                  displayName: "Errors",
                  rootFolderId: "root-e",
                  availability: "available",
                  scanState: "idle",
                  revision: 1,
                  folderCount: 0,
                  itemCount: 0,
                  lastScan: null,
                },
              ];
              return {
                status: "registered",
                created: true,
                rootIdentity: "same",
                source: {
                  id: "source-e",
                  displayName: "Errors",
                  rootFolderId: "root-e",
                  availability: "available",
                  scanState: "idle",
                  revision: 1,
                },
              };
            }
            if (state.nextAdd === "unsupported") {
              state.roots = [
                ...state.roots,
                {
                  sourceId: "source-u",
                  displayName: "Blank",
                  rootFolderId: "root-u",
                  availability: "available",
                  scanState: "idle",
                  revision: 1,
                  folderCount: 0,
                  itemCount: 0,
                  lastScan: null,
                },
              ];
              return {
                status: "registered",
                created: true,
                rootIdentity: "same",
                source: {
                  id: "source-u",
                  displayName: "Blank",
                  rootFolderId: "root-u",
                  availability: "available",
                  scanState: "idle",
                  revision: 1,
                },
              };
            }
            state.roots = [
              ...state.roots,
              {
                sourceId: "source-c",
                displayName: "Trips",
                rootFolderId: "root-c",
                availability: "available",
                scanState: "idle",
                revision: 1,
                folderCount: 0,
                itemCount: 1,
                lastScan: null,
              },
            ];
            return {
              status: "registered",
              created: true,
              rootIdentity: "same",
              source: {
                id: "source-c",
                displayName: "Trips",
                rootFolderId: "root-c",
                availability: "available",
                scanState: "idle",
                revision: 1,
              },
            };
          case "scan_source": {
            const jobId = "job-" + nextJob++;
            state.lastJobId = jobId;
            state.jobs.set(jobId, {
              sourceId: args.sourceId,
              cancelled: false,
            });
            if (args.sourceId === "source-e") {
              setTimeout(() => {
                emit(
                  "scan:error",
                  envelope(2, jobId, "source-e", {
                    error: {
                      code: "SCAN_IO_ERROR",
                      message: "Finalisation failed.",
                      retryable: true,
                    },
                  }),
                );
              }, 40);
              return started(jobId, "source-e");
            }
            if (args.sourceId === "source-g") {
              setTimeout(() => {
                const grow = state.roots.find(
                  (entry: any) => entry.sourceId === "source-g",
                );
                if (grow) {
                  grow.itemCount = 1025;
                  grow.scanState = "completed";
                  grow.revision = 2;
                  grow.folderCount = 1;
                }
                state.items["root-g"] = [
                  item("item-g1", "root-g", "root.png"),
                  item("item-raw", "root-g", "raw.cr2", "cr2"),
                  item("item-gone", "root-g", "gone.png"),
                ];
                state.children["root-g"] = [
                  {
                    id: "folder-events",
                    parentId: "root-g",
                    name: "Events",
                    relativePath: "Events",
                    depth: 1,
                    childFolderCount: 16,
                    itemCount: 0,
                    descendantItemCount: 975,
                  },
                ];
                state.items["folder-events"] = [];
                state.children["folder-events"] = [
                  {
                    id: "folder-2024",
                    parentId: "folder-events",
                    name: "2024",
                    relativePath: "Events/2024",
                    depth: 2,
                    childFolderCount: 1,
                    itemCount: 2,
                    descendantItemCount: 3,
                  },
                  {
                    id: "folder-empty",
                    parentId: "folder-events",
                    name: "Empty",
                    relativePath: "Events/Empty",
                    depth: 2,
                    childFolderCount: 0,
                    itemCount: 0,
                    descendantItemCount: 0,
                  },
                  ...Array.from({ length: 14 }, (_, index) => {
                    const name = `Series ${String(index + 1).padStart(2, "0")}`;
                    return {
                      id: `folder-series-${index + 1}`,
                      parentId: "folder-events",
                      name,
                      relativePath: `Events/${name}`,
                      depth: 2,
                      childFolderCount: 0,
                      itemCount: 0,
                      descendantItemCount: 0,
                    };
                  }),
                ];
                state.items["folder-2024"] = [
                  item("item-2024-1", "folder-2024", "jan.png"),
                  item("item-2024-2", "folder-2024", "feb.png"),
                ];
                state.children["folder-2024"] = [
                  {
                    id: "folder-highlights",
                    parentId: "folder-2024",
                    name: "Highlights",
                    relativePath: "Events/2024/Highlights",
                    depth: 3,
                    childFolderCount: 0,
                    itemCount: 1,
                    descendantItemCount: 1,
                  },
                ];
                state.items["folder-highlights"] = [
                  item("item-h1", "folder-highlights", "best.png"),
                ];
                finish(jobId, "source-g", "completed", 1025, 2, {});
              }, 60);
              return started(jobId, "source-g");
            }
            if (args.sourceId === "source-u") {
              setTimeout(
                () =>
                  finish(jobId, "source-u", "completed", 0, 2, {
                    unsupportedFiles: 3,
                  }),
                80,
              );
              return started(jobId, "source-u");
            }
            setTimeout(() => {
              const job = state.jobs.get(jobId);
              if (!job || job.cancelled) return;
              emit(
                "scan:event",
                envelope(2, jobId, args.sourceId, {
                  frame: {
                    ...started(jobId, args.sourceId),
                    event: "scan.progress",
                    batch: 1,
                    itemsAdded: 1,
                  },
                }),
              );
              setTimeout(() => {
                if (!state.jobs.get(jobId)?.cancelled)
                  finish(jobId, args.sourceId, "completed", 1, 3);
              }, 1500);
            }, 20);
            return started(jobId, args.sourceId);
          }
          case "cancel_scan": {
            const job = state.jobs.get(args.jobId);
            if (!job) return { status: "notRunning", jobId: args.jobId };
            job.cancelled = true;
            setTimeout(
              () => finish(args.jobId, job.sourceId, "cancelled", 1, 3),
              80,
            );
            return { status: "cancelling", jobId: args.jobId };
          }
          case "read_preview":
            return png;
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
              message: "unexpected command: " + command,
              retryable: false,
            };
        }
      };

      (window as any).__PIXIERGE_DOCUMENT_TOKEN__ = token;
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
      // A stable nested fixture for the restore regression: URL query only,
      // so a reload re-seeds the same catalog without touching app storage.
      if (new URL(location.href).searchParams.get("pxfixture") === "restore") {
        const RESTORE_SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f61";
        const RESTORE_ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f64";
        const RESTORE_BRANCH = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f62";
        const RESTORE_NESTED = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f63";
        state.roots = [
          {
            sourceId: RESTORE_SOURCE,
            displayName: "Pictures",
            rootFolderId: RESTORE_ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 1,
            itemCount: 2,
            lastScan: null,
          },
        ];
        state.children[RESTORE_ROOT] = [
          {
            id: RESTORE_BRANCH,
            parentId: RESTORE_ROOT,
            name: "Branch",
            relativePath: "Branch",
            depth: 1,
            childFolderCount: 1,
            itemCount: 1,
            descendantItemCount: 2,
          },
        ];
        state.children[RESTORE_BRANCH] = [
          {
            id: RESTORE_NESTED,
            parentId: RESTORE_BRANCH,
            name: "Nested",
            relativePath: "Branch/Nested",
            depth: 2,
            childFolderCount: 0,
            itemCount: 1,
            descendantItemCount: 1,
          },
        ];
        state.items[RESTORE_ROOT] = [
          item("item-r1", RESTORE_ROOT, "one.png"),
          item("item-r2", RESTORE_ROOT, "two.png"),
        ];
        state.items[RESTORE_NESTED] = [
          item("item-rn", RESTORE_NESTED, "deep.png"),
        ];
      }
      // The same nested tree, but the remembered chain is on second pages.
      if (
        new URL(location.href).searchParams.get("pxfixture") === "restore-paged"
      ) {
        const PAGED_SOURCE = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f61";
        const PAGED_ROOT = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f64";
        const PAGED_BRANCH = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f62";
        const PAGED_NESTED = "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f63";
        state.roots = [
          {
            sourceId: PAGED_SOURCE,
            displayName: "Pictures",
            rootFolderId: PAGED_ROOT,
            availability: "available",
            scanState: "completed",
            revision: 1,
            folderCount: 1,
            itemCount: 2,
            lastScan: null,
          },
        ];
        state.folderPages[PAGED_SOURCE] = [
          [
            {
              id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f70",
              parentId: PAGED_ROOT,
              name: "Archived",
              relativePath: "Archived",
              depth: 1,
              childFolderCount: 0,
              itemCount: 0,
              descendantItemCount: 0,
            },
          ],
          [
            {
              id: PAGED_BRANCH,
              parentId: PAGED_ROOT,
              name: "Branch",
              relativePath: "Branch",
              depth: 1,
              childFolderCount: 1,
              itemCount: 1,
              descendantItemCount: 2,
            },
          ],
        ];
        state.folderPages[PAGED_BRANCH] = [
          [
            {
              id: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f71",
              parentId: PAGED_BRANCH,
              name: "Old",
              relativePath: "Branch/Old",
              depth: 2,
              childFolderCount: 0,
              itemCount: 0,
              descendantItemCount: 0,
            },
          ],
          [
            {
              id: PAGED_NESTED,
              parentId: PAGED_BRANCH,
              name: "Nested",
              relativePath: "Branch/Nested",
              depth: 2,
              childFolderCount: 0,
              itemCount: 1,
              descendantItemCount: 1,
            },
          ],
        ];
        state.folderPages[PAGED_NESTED] = [[]];
        state.items[PAGED_ROOT] = [
          item("item-r1", PAGED_ROOT, "one.png"),
          item("item-r2", PAGED_ROOT, "two.png"),
        ];
        state.items[PAGED_NESTED] = [item("item-rn", PAGED_NESTED, "deep.png")];
      }
      (window as any).__PX__ = {
        state,
        emit,
        envelope,
      };
    },
    { token: TOKEN },
  );
}

test.beforeEach(async ({ page }) => {
  await installHost(page);
  await page.goto(APP);
  await expect(page.getByRole("button", { name: /^Pictures/ })).toBeVisible();
});

test("switches roots without letting hidden frames change the visible library", async ({
  page,
}) => {
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
  await checkAccessibility(page);

  // Start the interrupted import on Pictures, then switch to Scans.
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText(/Importing…/)).toBeVisible();
  const jobId = await page.evaluate(
    () => (window as any).__PX__.state.lastJobId,
  );

  await page.getByRole("button", { name: /^Scans/ }).click();
  await expect(
    page.getByRole("button", { name: "Open scan.png" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Open one.png" })).toHaveCount(
    0,
  );

  // A frame and terminal for Pictures arrive while Scans is visible.
  await page.evaluate(
    ({ jobId }) => {
      const home = (window as any).__PX__;
      home.emit(
        "scan:event",
        home.envelope(2, jobId, "source-a", {
          frame: {
            event: "scan.progress",
            jobId,
            sourceId: "source-a",
            runId: "run-" + jobId,
            batchSize: 100,
            phase: "commit",
            batch: 1,
            foldersSeen: 1,
            itemsSeen: 99,
            itemsAdded: 99,
            batchFolders: 0,
            batchItems: 99,
          },
        }),
      );
      home.emit(
        "scan:finished",
        home.envelope(3, jobId, "source-a", {
          outcome: {
            state: "completed",
            jobId,
            sourceId: "source-a",
            runId: "run-" + jobId,
            foldersSeen: 1,
            itemsSeen: 99,
            itemsAdded: 99,
            skipped: 0,
            batchesCommitted: 1,
            partialReasons: [],
            revision: 9,
            startedAt: "",
            finishedAt: "",
          },
        }),
      );
    },
    { jobId },
  );

  await expect(page.getByText("99 images")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Scans/ })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open scan.png" }),
  ).toBeVisible();

  // Returning to Pictures shows its rows, not Scans' or the hidden counters.
  await page.getByRole("button", { name: /^Pictures/ }).click();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Open scan.png" })).toHaveCount(
    0,
  );
  await checkAccessibility(page);
});

test("picker cancel, overlap and failure are distinct outcomes", async ({
  page,
}) => {
  await page.getByRole("button", { name: /^Scans/ }).click();
  await expect(
    page.getByRole("button", { name: "Open scan.png" }),
  ).toBeVisible();

  // Cancelled panel: a short notice, no error, no change.
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "cancelled";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(page.getByText("No folder added.")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Open scan.png" }),
  ).toBeVisible();

  // Overlap: names the existing library and opens it.
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "overlap";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(page.getByText(/This folder overlaps/)).toBeVisible();
  await page.getByRole("button", { name: "Open Pictures" }).click();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();

  // Unreadable pick: a retryable message, library unchanged.
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "denied";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(
    page.getByText(
      "This folder cannot be accessed. Check permissions and try again.",
    ),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
});

test("cancels one import, keeps committed rows, retries and shows previews", async ({
  page,
}) => {
  const tile = page.getByRole("button", { name: "Open one.png" });
  await expect(tile).toBeVisible();

  // The interrupted import offers Retry, never Cancel.
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel import" })).toHaveCount(
    0,
  );

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(
    page.getByRole("button", { name: "Cancel import" }),
  ).toBeVisible();
  // Focus returns to the grid the import updates, not to the document.
  await expect(page.locator(".grid-scroll")).toBeFocused();
  await page.getByRole("button", { name: "Cancel import" }).click();
  await expect(page.getByText(/Import cancelled\./)).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  // The pressed control was replaced; focus moves to the row's next action.
  await expect(page.getByRole("button", { name: "Retry" })).toBeFocused();

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText(/Import finished\./)).toBeVisible({
    timeout: 5000,
  });

  // Previews come back as bytes from the stub and become blob URLs in the grid.
  await expect(page.locator(".image-grid img").first()).toHaveAttribute(
    "src",
    /^blob:/,
  );
});

test("no supported images is a distinct, accessible outcome", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "unsupported";
  });
  await page.getByRole("button", { name: "Add folder" }).click();

  await expect(
    page.getByRole("heading", { name: "No supported images" }),
  ).toBeVisible();
  await expect(
    page.getByText(/This folder has files, but none are image formats/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Add a different folder" }),
  ).toBeVisible();
  await checkAccessibility(page);
});

test("durable selection keeps file mutations disabled and accessible", async ({
  page,
}) => {
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "Select all" }).click();

  for (const name of ["Move", "Copy", "Delete"]) {
    await expect(
      page.getByRole("button", { name, exact: true }),
    ).toBeDisabled();
  }
  await expect(
    page.getByText(/File actions aren.t available yet\./),
  ).toBeVisible();
  await checkAccessibility(page);

  // A disabled control cannot open a mutation dialog or hide the rows.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
});

test("a first import into an empty library reveals nested folders lazily", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "growing";
  });
  await page.getByRole("button", { name: "Add folder" }).click();

  await expect(page.getByText(/Import finished\./)).toBeVisible({
    timeout: 5000,
  });
  // The root reports 1,025 across the tree but one direct item; that direct
  // row must render instead of the pre-import empty panel.
  await expect(page.getByRole("button", { name: /^Grow 1,025/ })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open root.png" }),
  ).toBeVisible();
  await expect(page.getByText("No images in this folder")).toHaveCount(0);

  // Expanding a folder reads only that folder's child page (Events has no
  // direct items, two subfolders and 975 indexed descendants).
  await page.getByRole("button", { name: "Expand Grow" }).click();
  await page.getByRole("button", { name: "Expand Events" }).click();
  const tree = page.getByRole("navigation", { name: "Folders" });
  await expect(tree.getByRole("button", { name: /^2024 3/ })).toBeVisible();
  await expect(tree.getByRole("button", { name: /^Empty 0/ })).toBeVisible();

  // Selecting the children-only folder shows the same top-aligned subfolder
  // strip as a mixed folder, without a centred intermediate state.
  await tree.getByRole("button", { name: /^Events 975/ }).click();
  const childStrip = page.getByRole("group", { name: "Subfolders in Events" });
  await expect(childStrip).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "This folder has subfolders" }),
  ).toHaveCount(0);
  await expect(page.getByText("No images in this folder")).toHaveCount(0);
  await expect(page.getByText("Add a different folder")).toHaveCount(0);

  // A mixed folder: its own previews plus a nested child.
  await childStrip.getByRole("button", { name: /^2024/ }).click();
  await expect(
    page.getByRole("button", { name: "Open jan.png" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Open feb.png" }),
  ).toBeVisible();
  await tree.getByRole("button", { name: "Expand 2024" }).click();
  await expect(
    tree.getByRole("button", { name: /^Highlights 1/ }),
  ).toBeVisible();

  // The nested leaf loads its own page.
  await tree.getByRole("button", { name: /^Highlights 1/ }).click();
  await expect(
    page.getByRole("button", { name: "Open best.png" }),
  ).toBeVisible();

  // A genuinely empty leaf keeps the leaf empty state.
  await tree.getByRole("button", { name: /^Empty 0/ }).click();
  await expect(page.getByText("No images in this folder")).toBeVisible();
  await checkAccessibility(page);
});

test("children-only many-folder cards remain bounded and keyboard reachable", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "growing";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(page.getByText(/Import finished\./)).toBeVisible({
    timeout: 5000,
  });
  await page.getByRole("button", { name: "Expand Grow" }).click();
  await page.getByRole("button", { name: "Expand Events" }).click();
  const tree = page.getByRole("navigation", { name: "Folders" });
  await tree.getByRole("button", { name: /^Events 975/ }).click();

  const strip = page.getByRole("group", { name: "Subfolders in Events" });
  await expect(strip).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "This folder has subfolders" }),
  ).toHaveCount(0);
  const cards = strip.locator(".folder-tile");
  await expect(cards).toHaveCount(12);
  await expect(strip).toContainText(
    "Showing the first 12 subfolders. Open the sidebar for the rest.",
  );
  await expect(strip).toHaveCSS("overflow-y", "auto");

  await page.setViewportSize({ width: 640, height: 480 });
  const bounds = await strip.evaluate((node) => ({
    maxHeight: getComputedStyle(node).maxHeight,
    clientHeight: node.clientHeight,
    scrollHeight: node.scrollHeight,
    pageOverflow: document.documentElement.scrollWidth - innerWidth,
  }));
  expect(bounds.maxHeight).toBe("120px");
  expect(bounds.scrollHeight).toBeGreaterThan(bounds.clientHeight);
  expect(bounds.pageOverflow).toBe(0);

  await cards.first().focus();
  for (let index = 0; index < 11; index += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(cards.last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("No images in this folder")).toBeVisible();
});

test("viewer reads durable bytes and terminates on unsupported or unavailable", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "growing";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(page.getByText(/Import finished\./)).toBeVisible({
    timeout: 5000,
  });

  // A supported item shows its bounded original bytes, never a stuck loader.
  await page.getByRole("button", { name: "Open root.png" }).click();
  const viewer = page.getByRole("dialog", { name: /Image viewer/ });
  await expect(viewer.locator("img.full-image")).toHaveAttribute(
    "src",
    /^blob:/,
  );
  await expect(viewer.getByText("Loading image")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  // An unsupported format terminates with its own copy.
  await page.getByRole("button", { name: "Open raw.cr2" }).click();
  await expect(
    viewer.getByRole("heading", { name: "Image unavailable" }),
  ).toBeVisible();
  await expect(
    viewer.getByText("This format can’t be shown in the viewer."),
  ).toBeVisible();
  await expect(viewer.getByText("Loading image")).toHaveCount(0);
  await page.keyboard.press("Escape");

  // An unavailable file terminates, and retrying stays terminal.
  await page.getByRole("button", { name: "Open gone.png" }).click();
  await expect(
    viewer.getByRole("heading", { name: "Image unavailable" }),
  ).toBeVisible();
  await expect(
    viewer.getByText("This image is no longer available."),
  ).toBeVisible();
  await viewer.getByRole("button", { name: "Try again" }).click();
  await expect(
    viewer.getByText("This image is no longer available."),
  ).toBeVisible();
  await checkAccessibility(page);
});

test("restores the last selected nested folder after a reload", async ({
  page,
}) => {
  await page.goto(`${APP}?pxfixture=restore`);
  const tree = page.getByRole("navigation", { name: "Folders" });
  await expect(tree.getByRole("button", { name: /^Branch 2/ })).toBeVisible();
  await page.getByRole("button", { name: "Expand Branch" }).click();
  await tree.getByRole("button", { name: /^Nested 1/ }).click();
  await expect(
    page.getByRole("button", { name: "Open deep.png" }),
  ).toBeVisible();

  const stored = await page.evaluate(() =>
    localStorage.getItem("pixierge.lastSelectedFolder"),
  );
  expect(stored).toContain("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f63");
  expect(stored).toContain("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f62");
  expect(stored).not.toContain("/");

  await page.reload();
  // The exact folder reopens through its bounded pages, with the ancestor
  // row visible and the sidebar current item marked.
  await expect(
    page.getByRole("button", { name: "Open deep.png" }),
  ).toBeVisible();
  await expect(tree.getByRole("button", { name: /^Nested 1/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(tree.getByRole("button", { name: /^Branch 2/ })).toBeVisible();
  await checkAccessibility(page);
});

test("falls back to the root when the remembered folder is gone", async ({
  page,
}) => {
  await page.goto(`${APP}?pxfixture=restore`);
  await page.evaluate(() =>
    localStorage.setItem(
      "pixierge.lastSelectedFolder",
      JSON.stringify({
        sourceId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f61",
        folderId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f77",
        ancestors: ["0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f62"],
      }),
    ),
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
  const tree = page.getByRole("navigation", { name: "Folders" });
  await expect(
    tree.getByRole("button", { name: /^Pictures 2/ }),
  ).toHaveAttribute("aria-current", "page");
  expect(
    await page.evaluate(() =>
      localStorage.getItem("pixierge.lastSelectedFolder"),
    ),
  ).toBeNull();
  await checkAccessibility(page);
});

test("discards a malformed remembered folder", async ({ page }) => {
  await page.goto(`${APP}?pxfixture=restore`);
  await page.evaluate(() =>
    localStorage.setItem("pixierge.lastSelectedFolder", "{not-json"),
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Open one.png" }),
  ).toBeVisible();
  expect(
    await page.evaluate(() =>
      localStorage.getItem("pixierge.lastSelectedFolder"),
    ),
  ).toBeNull();
});

test("restores a remembered folder that sits beyond the first page", async ({
  page,
}) => {
  await page.goto(`${APP}?pxfixture=restore-paged`);
  const tree = page.getByRole("navigation", { name: "Folders" });
  // Only the first page is visible before the restore runs.
  await expect(tree.getByRole("button", { name: /^Archived 0/ })).toBeVisible();
  await expect(tree.getByRole("button", { name: /^Branch 2/ })).toHaveCount(0);

  await page.evaluate(() =>
    localStorage.setItem(
      "pixierge.lastSelectedFolder",
      JSON.stringify({
        sourceId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f61",
        folderId: "0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f63",
        ancestors: ["0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f62"],
      }),
    ),
  );
  await page.reload();

  // Both levels paged once, so the exact folder reopens.
  await expect(
    page.getByRole("button", { name: "Open deep.png" }),
  ).toBeVisible();
  await expect(tree.getByRole("button", { name: /^Nested 1/ })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(tree.getByRole("button", { name: /^Branch 2/ })).toBeVisible();
  expect(
    await page.evaluate(() =>
      localStorage.getItem("pixierge.lastSelectedFolder"),
    ),
  ).toContain("0193b1a0-7c2e-7a11-9d3f-6a1c2b4d5f63");
  await checkAccessibility(page);
});

test("a mixed folder lists direct child tiles above its own photos", async ({
  page,
}) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "growing";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(page.getByText(/Import finished\./)).toBeVisible({
    timeout: 5000,
  });

  const main = page.getByRole("main");
  const strip = main.getByRole("group", { name: "Subfolders in Grow" });
  await expect(
    strip.getByRole("button", { name: /^Events 975/ }),
  ).toBeVisible();
  await expect(
    main.getByRole("button", { name: "Open root.png" }),
  ).toBeVisible();
  // Only direct children appear: no descendant photo on the root page.
  await expect(main.getByRole("button", { name: "Open jan.png" })).toHaveCount(
    0,
  );
  const above = await main.evaluate((element) => {
    const tile = element.querySelector(".folder-strip .folder-tile");
    const photo = element.querySelector('button[aria-label="Open root.png"]');
    return Boolean(
      tile &&
      photo &&
      tile.compareDocumentPosition(photo) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
  expect(above).toBe(true);
  const mixedStripBox = await strip.boundingBox();

  // The tile navigates to the children-only folder, which uses the same
  // top-aligned strip and has no centred intermediary copy.
  await strip.getByRole("button", { name: /^Events 975/ }).click();
  const childStrip = main.getByRole("group", { name: "Subfolders in Events" });
  await expect(childStrip).toBeVisible();
  const childStripBox = await childStrip.boundingBox();
  expect(childStripBox?.x).toBeCloseTo(mixedStripBox!.x, 0);
  expect(childStripBox?.y).toBeCloseTo(mixedStripBox!.y, 0);
  await expect(
    main.getByRole("heading", { name: "This folder has subfolders" }),
  ).toHaveCount(0);
  await expect(
    main.getByText("Choose a subfolder to see its images."),
  ).toHaveCount(0);

  // A nested mixed folder gets the same treatment above its own photos.
  await childStrip.getByRole("button", { name: /^2024/ }).click();
  await expect(
    main.getByRole("button", { name: "Open jan.png" }),
  ).toBeVisible();
  const nestedStrip = main.getByRole("group", { name: "Subfolders in 2024" });
  await expect(
    nestedStrip.getByRole("button", { name: /^Highlights 1/ }),
  ).toBeVisible();
  await checkAccessibility(page);
});

test("a newer store schema offers no rebuild action", async ({ page }) => {
  await page.goto(`${APP}?pxfixture=newer`);
  await expect(
    page.getByRole("heading", { name: "This library needs a newer Pixierge" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Start a new library" }),
  ).toHaveCount(0);
  await expect(page.getByText(/Update Pixierge to open it/)).toBeVisible();
  await checkAccessibility(page);
});

test("an unavailable store keeps an actionable retry", async ({ page }) => {
  await page.goto(`${APP}?pxfixture=store-unavailable`);
  await expect(
    page.getByRole("heading", { name: "The library store can’t be opened" }),
  ).toBeVisible();
  await expect(
    page.getByText(/could not create its application data directory/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect(page.getByText(/fix the folder permissions/)).toBeVisible();
});

test("an unfinalised scan says the run was not saved", async ({ page }) => {
  await page.evaluate(() => {
    (window as any).__PX__.state.nextAdd = "scan-error";
  });
  await page.getByRole("button", { name: "Add folder" }).click();
  await expect(
    page.getByText(
      "The import stopped before it could be saved. Retry to finish it.",
    ),
  ).toBeVisible();
  await expect(
    page.getByText(/will show as interrupted after reopening Pixierge/),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await checkAccessibility(page);
});
