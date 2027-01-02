# Pixierge

Pixierge aims to make personal media easier to organise, find and manage.

It brings media management and automation together through flexible workflows and extensions, while keeping users in control of their files and data.

## Run the frontend

Requires Node.js 24+ and npm 11+.

```sh
npm ci
npm run dev
```

Open [Pixierge](http://localhost:5173). The frontend starts with an empty library. Add a local folder to browse supported images, open an image, zoom and navigate with arrow keys. Collapse the folders panel or hide filenames to reclaim space. The sun/moon control beside Notifications switches between the existing light and dark palettes and remembers the preference locally.

```sh
npm run storybook
```

Open [Storybook](http://localhost:6006/?path=/story/milestone-1-media-browser--browse) for Foundations, reusable Components and complete media-browser Flows. Existing story URLs are preserved. Five/eight-level folders, selection, recovery and large-library samples use synthetic fixtures; changing fixture controls deliberately starts a fresh preview session. Storybook theme controls are independent of the saved app preference.

## Run the local desktop app

The initial native target is Apple Silicon on the currently tested macOS setup. Install Node.js 24+, npm 11+, Rust and Xcode with its macOS SDK. The native build was tested with Rust 1.97.1. From a clean checkout:

```sh
npm ci
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run desktop:dev
```

To build a local application bundle:

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer npm run desktop:build -- --bundles app
```

The bundle is written to `target/release/bundle/macos/Pixierge.app`. The scoped Xcode override avoids changing the system-wide developer tools selection. The build was produced on macOS 27.2.1 (Apple Silicon) with Xcode 27.2, Node.js 24.13 and npm 11.6; the release bundle embeds the frontend, so the built app does not depend on the Vite development server.

The local build has an ad hoc linker-signed executable; release signing and notarization are not configured. App data and disposable cache live in the operating system’s application directories under `com.pixierge.desktop`; the build writes the bundle only and does not touch those directories. A second launch does not open another window: if the running instance cannot be reached, startup reports that Pixierge is already running and exits instead. If startup cannot create its application-data or cache directory, it exits with a message on standard error that says which of the two failed, asks you to check permissions and restart Pixierge, and does not delete existing files. Confirm the local artifact with:

```sh
file target/release/bundle/macos/Pixierge.app/Contents/MacOS/pixierge-desktop
shasum -a 256 target/release/bundle/macos/Pixierge.app/Contents/MacOS/pixierge-desktop
```

## Workspace structure

- `apps/desktop`: runnable Vite/React frontend, media-browser feature, Storybook configuration and browser tests. The Tauri host lives in `apps/desktop/src-tauri`.
- `packages/ui`: shared Button, search, notifications, theme/grid controls, design tokens and component styles. This private source package is compiled by the consuming app.
- `crates/pixierge-core`: Rust workspace foundation.

Storybook photos live in `apps/desktop/storybook-public` and are excluded from the app's build. Runtime components share their source with the stories. Fixtures are isolated in the Storybook preview boundary.

## Design QA

[Frontend design QA](docs/frontend/design-qa.md) describes the expected interactions, responsive behavior, repeatable checks and known limitations. Generated screenshots, videos and dated review records remain in ignored local storage.

## Current behavior

Local files remain on the device. Grid thumbnails are generated on demand with a bounded decode queue and URL cache; the original is opened in the viewer. The media grid is virtualized, folder lookups are indexed and selection supports Select all without allocating one entry per image.

Libraries and Move/Copy/Delete actions currently operate within the session. These actions do not modify original files; dialogs explain this before confirmation. Reloading clears the library. Selected local subfolders are currently flattened into the selected root. Notifications show an empty state without a backend feed. Persistent catalogs, native file access and actual filesystem actions require further implementation.

## Validation

```sh
npm test
npm run typecheck
npm run format:check
npm run build
npm run build-storybook
npx playwright install chromium
npm run test:browser
npm run check:rust
npm run validate -- rust-test
npm run format:rust:check
```

`test:browser` builds both frontends and starts isolated app/Storybook previews on `127.0.0.1:5174` and `127.0.0.1:6007`. It checks local-folder browsing, viewer/selection/Undo, keyboard focus, responsive navigation, theme persistence, component stories, accessibility and bounded thumbnail work with distinct synthetic large images. Use `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` to select an existing Chromium installation. Measurements are local observations, not guarantees for other devices; physical mobile, Safari and Firefox checks remain separate.

## CI checks and PR evidence

Pull requests and merge groups run the same checks locally available through
`npm run validate -- --full`. The stable top-level CI statuses are **Unit tests**,
**Integration tests**, **E2E tests** and **Performance tests**; **Frontend lint**
and **Rust lint** remain separate required checks. Each aggregate requires every
child job to succeed and fails on a failed, cancelled, skipped or missing child.
Performance tests retain the search and thumbnail logs and measurements and fail
if either measurement is absent.

Before opening a PR, run the relevant local gate, retain its report, and include
the tested revision, commands and results (and any limitations) in the PR
verification section. Describe delivered behavior and safe evidence only; keep
private plans out of the repository.

## License

[Apache-2.0](LICENSE)

## Local validation and approval evidence

The desktop commands select the full Xcode developer directory for their own process on macOS. Override `DEVELOPER_DIR` when Xcode is installed elsewhere; no global toolchain switch is needed.

```sh
npm run preflight -- desktop
npm run desktop:dev
npm run desktop:build -- --bundles app
npm run preflight -- browser
npm run validate -- unit
npm run validate -- browser --grep "mobile navigation"
npm run validate -- performance
npm run validate -- coverage
npm run validate -- --full
```

## Coverage policy

The `npm run coverage` command runs frontend and Rust coverage collection, then validates against coverage policy floors. Configure floors and exceptions in `coverage-policy.json` at the repository root. Exceptions require owner approval, a reason, follow-up ID, approver and expiration date. Expired or malformed exceptions fail validation. Use `npm run validate -- coverage` to run the coverage policy gate in isolation.

A focused browser run uses existing app and Storybook builds; rebuild changed inputs first with `npm run validate -- build` and `npm run validate -- storybook`. `npm run test:browser` rebuilds both automatically. The full automated gate includes tooling tests, unit tests, types, formatting, app/Storybook builds, browser tests and Rust checks including `cargo test --workspace --locked`. On macOS it also runs the native desktop smoke suite and screenshot comparisons. Independent review and any lifecycle criteria outside those scenarios still require their own evidence.

The full gate runs both existing performance budgets. Use `npm run validate -- search-performance` or `npm run validate -- thumbnail-performance` to run one budget. The thumbnail check builds the app and Storybook before running Chromium. Each check emits a measurement JSON file beside its log. The Performance workflow runs the two checks as separate macOS jobs and retains their reports.

The local lint checks run with `npm run validate -- lint-frontend` and `npm run validate -- lint-rust`. Frontend lint covers production TypeScript and React, with type-aware rules, React Hooks checks and JSX accessibility rules. Rust lint covers all workspace targets. Install the pinned lint toolchain with `rustup toolchain install 1.97.1 --profile minimal --component clippy`.

The existing React diagnostics are documented at their exact call sites, and the Rust baseline records exact diagnostic source text. New findings fail validation. Remove resolved lint suppressions with the fix. CI uses the same validator commands.

Use `npm run coverage:frontend` to write frontend coverage to `.local/coverage/frontend/`. For the Rust workspace report, install the matching LLVM tools with `rustup component add llvm-tools-preview` and `cargo install cargo-llvm-cov --version 0.9.4 --locked`, then run `npm run coverage:rust`. It writes `.local/coverage/rust/coverage.json`, `coverage.lcov`, and `coverage-policy.json`. The Rust report excludes standalone integration test and search benchmark sources, and masks inline `#[cfg(test)]` item spans for policy totals while the raw report remains available. These reports establish the measured baseline for work on PR coverage gates.

The runner writes full logs and a JSON report under ignored `.local/validation/<run>/`. Reports identify commands, exit codes, durations, environment and a Git HEAD plus source fingerprint (including nonignored dirty/untracked files). Source changes during a run prevent a passing report. Relevant dependency/environment changes also invalidate prior evidence; reports are not an automatic acceptance gate or cache.

To run just the native checks on macOS, or watch the scenario in the app window:

```sh
npm run validate -- desktop
npm run test:desktop -- --watch
```

The suite launches Pixierge with a temporary catalog, imports a synthetic nested library, previews a long-named image, and checks the empty-folder state after relaunch. It supplies the synthetic folder at the native picker boundary. Three screenshots from the actual Tauri webview are compared with the macOS baselines at 1280 × 800 and 2× display scale. Actual screenshots and visual diffs are saved in a separate `.local/desktop-e2e/run-*` folder for each run. Review intended visual changes before running `npm run test:desktop -- --update-baselines` and inspect the resulting PNG changes.

Add a desktop scenario when it covers a distinct failure across the webview, Tauri commands, filesystem or lifecycle. Share reviewed screenshots and the verification results for approval. When automated coverage verifies the relevant behavior, it replaces the routine owner-run smoke test.

Desktop smoke results and screenshots are the default approval evidence for the app lifecycle. Video is user-driven. When the owner requests it, use `npm run demo:browser -- --recording-approved` to record the synthetic browser journey and inspect playback before sharing it.
