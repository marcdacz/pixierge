# PX-02-T04 private Storybook prototype

Design-only, fixture-only prototype for PX-02-T04 in the dedicated worktree
`/Users/marcdacz/src/worktrees/pixierge-px-02-t04`. No production integration,
no Tauri IPC, no SQLite, no filesystem writes, no recording, no commit.

- Baseline revision: `de5752efa662e1a3aaf66625720150fb224f36f4`
- Approved design revision: `54100d0` (reopen/recovery/states).
- This revision adds only what the approved production contract requires and
  the approved revision did not contain: **Cancel import**, **retained rows on
  stop**, and **preview states** (rendered HEIC/normal, unsupported, too large,
  unavailable) with synthetic fixtures. Everything approved earlier is
  unchanged in intent.
- Existing shell reused: baseline header (`HeaderSearch`, `ThemeToggle`,
  `NotificationBell`), `FolderSidebar`/`FolderTree`, `FolderSwitcher`,
  `BrowserToolbar`, `GridViewControls`, `PhotoModeToggle`, `SelectionHeader`,
  app dialog styles and tokens, and `gridWindow` from the shipped model.
- Mock boundary: `src/mock-catalog.ts` implements the approved
  `catalog_status` / `list_folders` / `list_items` / `ensure_source` payload
  shapes, the `cancel_scan` result (`cancelling`/`notRunning`), the per-job
  scan envelope (`jobId`, `sourceId`, `runId`, `seq`, then progress or
  terminal) and one session listener. No `File` arrays, object URLs or fixed
  production ids.
- Two shipped components could not be reused unchanged: `ImageGrid` has no
  per-tile preview state, so `src/prototype-grid.tsx` renders the same tile
  markup/classes and the same `gridWindow` layout with the state labels added.
  This is a prototype-only substitute, not a production change.

## Run

A read-only `node_modules` symlink to the primary checkout is already in the
worktree root.

```sh
cd /Users/marcdacz/src/worktrees/pixierge-px-02-t04/storybook-spikes/px-02-t04
../../node_modules/.bin/storybook dev -p 6104 --host 127.0.0.1 --no-open
# http://127.0.0.1:6104/?path=/story/spike-px-02-t04-add-and-reopen--scan-in-progress
```

Static build (output directory is throwaway, outside the checkout):

```sh
../../node_modules/.bin/tsc --noEmit -p tsconfig.json
../../node_modules/.bin/vitest run --config vitest.config.ts
../../node_modules/.bin/storybook build \
  -o /Users/marcdacz/.hermes/profiles/pixierge/cache/scratch/px-02-t04-storybook-2026-12-12-cancel-previews
```

## What this revision adds

### Cancel import

- One `Cancel import` control in the scan row, only while a live job frame is
  known. It is addressed by the job id the renderer received, never by library.
- On submit the control disables (`aria-disabled`, so focus is not dropped),
  the row reads `Cancelling…`, and the counters hold at the last committed
  batch (`CancelInProgress` pins this state).
- The terminal `cancelled` result reports committed work only, keeps every
  committed row in the grid, and offers `Retry import` (`ImportCancelled`).
- A cancel that arrives after the job ended answers `notRunning`; the UI shows
  `This import already stopped.` in the notice line, not an error. Covered by
  unit tests rather than a pre-set story.
- Interrupted imports still offer Retry, never Cancel.
- When the cancelled terminal lands, focus moves to the new `Retry import`
  action instead of dropping to the document.

### Retained rows

- The cancelled and interrupted states keep the same item identities; retrying
  extends the grid without renumbering or duplicating the committed rows
  (asserted in `mock-catalog.test.ts`).
- A late terminal message for a library the user already left updates that
  library's record only and never replaces the visible grid.

### Preview states

`src/preview-state.ts` mirrors the approved `read_preview` policy:

| State | Fixture | Tile |
| --- | --- | --- |
| rendered | `one.jpg` (JPEG), `photo.heic` (HEIC), `scan.tiff` (LZW TIFF) | real image, `object-fit: cover` |
| unsupported | `capture.dng` (RAW) | metadata tile: `No preview` + `DNG`, no read |
| too large | `huge.png` at 40 MiB (> 32 MiB cap) | metadata tile: `Preview too large` + `PNG` |
| unavailable | source `missing`/`denied` | `Preview unavailable` + format, library banner retained |
| decode failure | `broken.jpg` (not an image) | falls back to metadata, no broken-image icon |

The synthetic fixtures live in `public/spike-previews/` and were generated as a
640×400 gradient (PNG, then `sips` to JPEG/HEIC/TIFF; `broken.jpg` is text).
They are served by the prototype's own Storybook `staticDirs` entry. HEIC/TIFF
rendering in the review browser depends on WebKit; a browser that cannot decode
them shows the approved metadata fallback, which is also the production
fallback.

## Stories (Storybook ids)

`Spike/PX-02-T04 add and reopen`:

- `spike-px-02-t04-add-and-reopen--reopening`
- `spike-px-02-t04-add-and-reopen--reopen-last-viewed`
- `spike-px-02-t04-add-and-reopen--reopen-first-registered`
- `spike-px-02-t04-add-and-reopen--add-first-folder`
- `spike-px-02-t04-add-and-reopen--source-needs-permission`
- `spike-px-02-t04-add-and-reopen--source-missing`
- `spike-px-02-t04-add-and-reopen--interrupted-scan`
- `spike-px-02-t04-add-and-reopen--retry-fails-then-succeeds`
- `spike-px-02-t04-add-and-reopen--scan-in-progress`
- `spike-px-02-t04-add-and-reopen--cancel-in-progress`
- `spike-px-02-t04-add-and-reopen--import-cancelled`
- `spike-px-02-t04-add-and-reopen--store-recovery-required`
- `spike-px-02-t04-add-and-reopen--add-folder-overlaps`
- `spike-px-02-t04-add-and-reopen--persistent-actions-unavailable`
- `spike-px-02-t04-add-and-reopen--preview-states`
- `spike-px-02-t04-add-and-reopen--preview-unavailable`
- `spike-px-02-t04-add-and-reopen--light-theme`
- `spike-px-02-t04-add-and-reopen--preview-states-light`
- `spike-px-02-t04-add-and-reopen--narrow-needs-permission`
- `spike-px-02-t04-add-and-reopen--narrow-interrupted-scan`
- `spike-px-02-t04-add-and-reopen--narrow-import-cancelled`
- `spike-px-02-t04-add-and-reopen--narrow-preview-states`

## Behaviour under review (unchanged from `54100d0`)

- Startup restores the last viewed registered library, otherwise the first,
  otherwise the Add folder empty state. `Reopening` shows no guessed content.
- Unavailable libraries keep the last known folder, title, counts and item
  names; previews report unavailable and the action copy differs per state.
- `InterruptedScan` only says `Import was interrupted.` plus the persisted
  direct `itemCount`, with no total, percentage or time estimate.
- Error UX follows the reviewed PX-03 patterns: concise inline non-blocking
  errors with one useful action and the valid grid retained, explicit retry
  only, and scope-bound retries.
- Picker errors stay inside the Add folder dialog; store corruption remains an
  explicit alert with one recovery action.
- Selection in persistent mode keeps the accessible description for disabled
  Move/Copy/Delete; no session-only undo or completion is presented.
- Sidebar counts are direct folder counts; header search filters loaded items
  only and is not PX-03 catalog search.

## Scope

Private prototype. Not approved for production integration, public inclusion,
or journal edits beyond task evidence; task status and approvals are unchanged.
Production integration waits for owner approval of this material story revision.
