# PX-02-T04 private Storybook prototype

Design-only, fixture-only prototype for PX-02-T04 in the dedicated worktree
`/Users/marcdacz/src/worktrees/pixierge-px-02-t04`. No production integration,
no Tauri IPC, no SQLite, no filesystem writes, no recording, no commit.

- Baseline revision: `de5752efa662e1a3aaf66625720150fb224f36f4`
- Existing shell reused: baseline header (`HeaderSearch`, `ThemeToggle`,
  `NotificationBell`), `FolderSidebar`/`FolderTree`, `FolderSwitcher`,
  `BrowserToolbar`, `GridViewControls`, `PhotoModeToggle`, `ImageGrid`,
  `SelectionHeader`, app dialog styles and tokens.
- Mock boundary: `src/mock-catalog.ts` implements the approved
  `catalog_status` / `list_folders` / `list_items` / `ensure_source` payload
  shapes as a `CatalogAdapter`. `lastScan` matches the read contract (id,
  state, finishedAt — no counters); scan progress counters are modelled as a
  separate live `ScanProgress` stand-in. No `File` arrays, object URLs or fixed
  ids. `previewFor()` is a PX-04 placeholder that points at the existing
  Storybook photo fixture.

## Run

A read-only `node_modules` symlink to the primary checkout is already in the
worktree root.

```sh
cd /Users/marcdacz/src/worktrees/pixierge-px-02-t04/storybook-spikes/px-02-t04
../../node_modules/.bin/storybook dev -p 6104 --host 127.0.0.1 --no-open
# http://127.0.0.1:6104/?path=/story/spike-px-02-t04-add-and-reopen--reopen-last-viewed
```

Static build:

```sh
../../node_modules/.bin/tsc --noEmit -p tsconfig.json
../../node_modules/.bin/vitest run --config vitest.config.ts
../../node_modules/.bin/storybook build \
  -o /Users/marcdacz/.hermes/profiles/pixierge/cache/scratch/px-02-t04-storybook-aligned
```

## Behaviour under review

- Startup restores the last viewed registered library, otherwise the first
  registered library, otherwise the Add folder empty state. `Reopening` shows
  no guessed content while `catalog_status` is pending.
- Unavailable libraries (`SourceNeedsPermission`, `SourceMissing`) keep the
  last known folder, title, counts and item names; previews correctly report
  unavailable, and the action copy differs per state.
- `InterruptedScan` only says `Import was interrupted.` plus the persisted
  direct `itemCount` (`100 images indexed.`), with no total, percentage or time
  estimate, and offers an explicit `Retry import`. `lastScan` in the read
  contract carries state and finish time only; `ScanInProgress` counters come
  from a live scan event, not from `catalog_status`.
- Error UX follows the reviewed PX-03 patterns: concise inline non-blocking
  errors with one useful action and the valid grid retained, explicit retry
  only, and scope-bound retries. `RetryFailsThenSucceeds` fails the first
  retry (inline "Try again", grid kept, run still interrupted) and succeeds on
  the next. A retry's completion and failure are bound to the originating root:
  switching libraries mid-retry keeps the destination view, and the failure
  copy is not shown under another root. Late folder reads are ignored.
- Picker errors stay inside the Add folder dialog; store corruption remains an
  explicit alert with one recovery action rather than an inline row.
- Selection in persistent mode keeps the accessible description for disabled
  Move/Copy/Delete through a screen-reader-only note; no visible explanation
  row is rendered.
- `StoreRecoveryRequired` offers one explicit recovery action; it does not
  silently reset. `AddFolderOverlaps` shows the overlap error naming the
  existing library, with `Open Pictures` and a retry that adds another folder.
- `PersistentActionsUnavailable` keeps Move/Copy/Delete visible but disabled
  with an accessible reason; no session-only undo or completion is presented.
- Sidebar counts are direct folder counts; cross-folder count display stays a
  PX-03 decision. Search in the header filters the loaded mock items only and
  is not the PX-03 catalog search.
- Supported-types copy on the empty state is extended to the approved
  indexing list (adds HEIC and RAW) for review.

## Scope

Private prototype. Not approved for production integration, public inclusion,
or journal edits; task status and approvals are unchanged.
