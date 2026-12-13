# PX-03-S01 Storybook review prototype

Visible source for Marc's review in the dedicated detached worktree
`/Users/marcdacz/src/worktrees/pixierge-px-03-s01`. This is not production code:
no commit, push, publication or production integration is implied.

- Baseline revision: `4f9437367d9a2af4ed1d799969378c9f86e2f2c7` (rebased from `de5752efa662e1a3aaf66625720150fb224f36f4`)
- Storybook config: `.storybook/main.ts` (standalone config, reusing the
  worktree's `apps/desktop` components, `packages/ui` tokens and Storybook
  fixtures via `PIXIERGE_REPO`, defaulting to this worktree)
- Review plan and captured evidence stay in the journal:
  `/Users/marcdacz/src/journal/efforts/pixierge/features/03-folder-browsing-search/evidence/px-03-s01/`

## Setup

The worktree root already has a read-only dependency symlink:

```sh
cd /Users/marcdacz/src/worktrees/pixierge-px-03-s01
ln -sfn /Users/marcdacz/src/pixierge/node_modules node_modules   # only if absent
```

No install is required and the primary checkout is not modified. Override
`PIXIERGE_REPO` if the worktree moves.

## Run

```sh
cd /Users/marcdacz/src/worktrees/pixierge-px-03-s01/storybook-spikes/px-03-s01
../../node_modules/.bin/storybook dev -p 6103 --host 127.0.0.1 --no-open
# http://127.0.0.1:6103/?path=/story/spike-px-03-s01-scope--default
```

Static build and interaction check (review output kept separate from the earlier
local build):

```sh
../../node_modules/.bin/tsc --noEmit -p tsconfig.json
../../node_modules/.bin/vitest run --config vitest.config.ts
../../node_modules/.bin/storybook build \
  -o /Users/marcdacz/.hermes/profiles/pixierge/cache/scratch/px-03-s01-storybook-rebased
cd /Users/marcdacz/.hermes/profiles/pixierge/cache/scratch/px-03-s01-storybook-rebased
python3 -m http.server 6218 --bind 127.0.0.1
# in another shell:
cd /Users/marcdacz/src/worktrees/pixierge-px-03-s01/storybook-spikes/px-03-s01
STORYBOOK_URL=http://127.0.0.1:6218 node scripts/verify-interactions.mjs
```

The script finds an installed Playwright Chromium under
`~/Library/Caches/ms-playwright`; set `PLAYWRIGHT_CHROMIUM_PATH` to override.
Screenshots and `browser-results.json` are written to the journal evidence
directory by default (`SHOT_DIR` / `RESULT_FILE` override).

## Behaviour under review

- The mock shell reuses the complete baseline header (notifications + theme) and
  folder sidebar, including collapse/restore with keyboard focus. Notifications
  are a mock empty panel; no backend is connected.
- Immediate child folders render as accessible tiles above direct photos without
  a visible section heading; the `Subfolders` section label remains for assistive
  technology. Children-only folders show their tiles instead of a blank empty
  state; photo selection never includes tiles. On short screens the folder area
  scrolls and the photo grid keeps usable height.
- Breadcrumbs stay compact on deep paths (`root › … › parent › current`) with
  an accessible hidden-folder popover; ancestor/current widths are capped with
  responsive `ch` limits, and the current name ellipsizes but retains its full
  text/title. Spacing uses the 4px scale: 8px breadcrumb→title, 4px title→count,
  16px header→tiles/grid. The long folder heading is single-line ellipsis and
  cannot overlap the grid controls.
- Search is recursive and debounced by 220 ms. Its compact scope/count line sits
  under the search field only while searching. The input stays mounted, enabled
  and focused while results refresh, clear, or change folder scope.
- Scrolling near the grid bottom auto-loads the next page. A compact sentinel
  keeps a `Load more` fallback while more results remain; idle and exhausted
  results render no footer. Loading and page errors use a compact row with
  `Retry` only when needed. If a page fits without scrolling, a post-layout
  check auto-pages once; density/content shrink rechecks the threshold, and
  failures never auto-retry. Explicit paging/Retry focus the first appended
  result by ID, with the grid region as fallback.
- Selection shows only the existing toolbar `N selected`; unavailable file
  actions remain disabled without a prototype banner.

## Review diff

Only source/config/test scripts are marked intent-to-add (`git add -N`) so the
worktree diff displays them. `node_modules` and build output are excluded.

## Scope

Mock catalog only. No Tauri IPC, SQLite, filesystem writes, production
integration, viewer, native packaging or demo recording.
