# Frontend design QA

Use this guide to review the media browser in the app and Storybook. Shared components live in `packages/ui`; the media-browser feature and complete flow stories live in `apps/desktop`. Keep dated review records, screenshots, videos and machine-specific measurements in ignored local evidence storage.

## Main flow and responsive behavior

The app starts empty. Add a local folder, browse the virtualized grid, open an image, zoom or pan, navigate with left/right arrows, then Escape to return to the current tile. Replacing the library releases the previous file resources. Local imports currently flatten subfolders into the selected root; hierarchical navigation is exercised separately through five/eight-level Storybook fixtures.

On desktop, Collapse lives in the folder panel heading; Expand lives in the content toolbar. Both preserve the logo's position. Search occupies the header middle, with the theme toggle immediately left of Notifications.

On mobile, the brand and header actions occupy the first row and Search occupies the second. The folder title opens a scrollable hierarchy. Explicit Select or a 500ms touch long-press enters selection mode with a contextual header and bottom actions. Folder navigation and search are disabled during selection to protect it.

Photo-only mode uses square tiles with 4px gaps and hides captions while retaining accessible filenames. Its icon sits beside thumbnail sizing on desktop and density on mobile. Layout changes preserve the current image region and selection.

## Visual and accessibility checklist

- Preserve the Pixierge logo, semantic light/dark palette, Lucide icons and Inter-first/system font stack. Do not require remote fonts.
- Keep compact spacing and dense-app headings; use the existing design tokens and 4-point spacing system.
- Check selection through count, checks and outlines, with sufficient contrast in both themes.
- Keep visible keyboard focus, labelled icon controls, and usable precise/coarse-pointer targets. Check the header at 320px and the mobile folder popup at eight levels.
- Check dialog focus, failure/retry recovery, dismissal and focus return. Background controls must be unavailable while a blocking overlay is active.
- Check empty, loading, error/recovery, populated, disabled, hover, pressed and pending states.
- Check for document overflow, inaccessible hidden controls and lost focus when resizing or navigating beyond the mounted grid window.
- Confirm theme changes preserve browsing state; only the app preference persists across reload. Storybook themes remain independent of that preference.

## Interaction checks

| Surface        | Expected behavior                                                                                                      | Verification source                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Library        | Empty start, loading/cancel, error/retry and populated grid                                                            | [Browser tests](../../apps/desktop/src/media-browser/browser.test.tsx), [flow stories](../../apps/desktop/src/media-browser/browser.stories.tsx)                             |
| Grid/viewer    | Bounded mounting, virtual-boundary keyboard navigation, zoom/pan, disabled ends, Escape and focus return               | [Browser interactions](../../apps/desktop/tests/e2e/specs/browser.spec.ts)                                                                                                   |
| Selection      | Visible count/checks, Select all/invert/clear, disabled actions at zero                                                | [Selection tests](../../apps/desktop/src/media-browser/selection.test.tsx)                                                                                                   |
| Actions        | Confirmation, locked pending destination, preserved selection on failure, focused Retry, safe Undo with an open viewer | [Regression tests](../../apps/desktop/src/media-browser/review-regressions.test.tsx), [browser interactions](../../apps/desktop/tests/e2e/specs/browser.spec.ts)             |
| Search/folders | “Search” placeholder, scoped filename filtering, clear/no-results recovery, nested navigation and descendant counts    | [Header/folder tests](../../apps/desktop/src/media-browser/header-and-folders.test.tsx)                                                                                      |
| Notifications  | Nonmodal empty panel, Escape/outside dismissal and focus return                                                        | [Header tests](../../apps/desktop/src/media-browser/header-and-folders.test.tsx)                                                                                             |
| Theme          | Icon beside bell, keyboard operation, preserved library/selection/navigation, persistence and storage failure recovery | [Theme tests](../../apps/desktop/src/use-theme.test.tsx), [app browser tests](../../apps/desktop/tests/e2e/specs/app.spec.ts)                                                |
| Thumbnails     | Source replacement recovers an error; queued local generation remains bounded and releases URLs                        | [Regression tests](../../apps/desktop/src/media-browser/review-regressions.test.tsx), [grid stories](../../apps/desktop/src/media-browser/components/image-grid.stories.tsx) |

Move, Copy and Delete change in-memory session records and counts. Dialogs must explain that originals stay untouched. Reload clears the media library; only the theme preference persists.

## Run the checks

From the repository root:

```sh
npm run storybook
npm test
npm run typecheck
npm run format:check
npm run test:browser
```

The browser command builds the app and Storybook first. Useful stories include [mobile selection](http://localhost:6006/?path=/story/milestone-1-media-browser--mobile-selection), [action recovery](http://localhost:6006/?path=/story/milestone-1-media-browser--selection-recovery), [eight-level folders](http://localhost:6006/?path=/story/milestone-1-media-browser--eight-level-folders) and the [theme control](http://localhost:6006/?path=/story/components-search--theme). App tests exercise the same controls outside Storybook.

Axe checks cover applicable WCAG 2.0/2.1/2.2 AA rules on the exercised states. They complement manual visual, keyboard, assistive-technology and physical-device checks; they are not accessibility certification.

The [performance runner](../../apps/desktop/tests/performance/thumbnail.spec.ts) measures 120 distinct synthetic 6MP images, frame intervals, first preview, mounted tiles, decode concurrency and sampled memory. The 10,000-record story repeats 12 photographs and checks bounded rendering. Neither establishes a cross-device FPS guarantee. The [demo runner](../../apps/desktop/tests/e2e/specs/demo.spec.ts) recreates actual app/Storybook interactions and writes its media to ignored storage.

## Known limits

Local imports flatten subfolders. Libraries/actions remain session-only; persistent catalogs, native packaging, filesystem mutations and a notification backend are not implemented. Folder lookups are indexed, but large flat or fully expanded trees are not virtualized. Chromium responsive checks do not establish Safari/Firefox or physical-device behavior.
