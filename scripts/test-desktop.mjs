import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  copyFile,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { remote } from "webdriverio";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

const watch = process.argv.includes("--watch");
const updateBaselines = process.argv.includes("--update-baselines");
// Opt-in escape hatch for hosted macOS runners whose default display cannot
// produce the strict 2560x1600 (1280x800 at 2x) captures. Only the Native
// macOS E2E CI step sets this; local runs keep strict behavior.
const allowNon2x = process.env.PIXIERGE_E2E_ALLOW_NON_2X === "1";
assert.equal(
  process.platform,
  "darwin",
  "Desktop smoke baselines are for macOS",
);

const targetDir = new URL(
  "../apps/desktop/src-tauri/target/desktop-e2e/",
  import.meta.url,
);
const build = spawnSync(
  "npm",
  [
    "run",
    "desktop:build",
    "--",
    "--debug",
    "--no-bundle",
    "--features",
    "desktop-e2e",
    // The pinned npm CLI/API (2.13.0) and Cargo tauri crate (2.11.5) are a
    // known same-major/minor mismatch in this workspace; the CLI refuses the
    // native smoke build unless this guard is bypassed.
    "--ignore-version-mismatches",
  ],
  {
    env: {
      ...process.env,
      CARGO_TARGET_DIR: fileURLToPath(targetDir),
    },
    stdio: "inherit",
  },
);
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

async function reservePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  server.close();
  await once(server, "close");
  return port;
}

// Pixierge rejects source paths that traverse symlinks, including macOS /var.
const profile = await mkdtemp(join(await realpath(tmpdir()), "pixierge-e2e-"));
const fixture = join(profile, "Smoke Library");
const folderName =
  "A deliberately long folder name that should stay usable in the sidebar";
const filename =
  "A deliberately long image filename that should stay usable in the grid and viewer.png";
const openImage = `button[aria-label="Open ${filename}"]`;

const baselineDirectory = new URL(
  "../apps/desktop/e2e/baselines/macos-1280x800-2x/",
  import.meta.url,
);
const artifactRoot = new URL("../.local/desktop-e2e/", import.meta.url);
const snapshots = new Map();
// Snapshots whose captures ran at a non-2x scale (only possible when
// allowNon2x is set). They are recorded for artifacts but never compared or
// used to update baselines.
const skippedSnapshots = new Set();
let app;
let appExit;
let browser;
let profile2;
let profile3;

async function launch(selectedFolder, profileDirectory = profile) {
  const port = await reservePort();
  const binary = new URL("debug/pixierge-desktop", targetDir);
  const env = { ...process.env };
  delete env.PIXIERGE_E2E_FIXTURE;
  if (selectedFolder) env.PIXIERGE_E2E_FIXTURE = selectedFolder;
  app = spawn(fileURLToPath(binary), {
    env: {
      ...env,
      PIXIERGE_E2E_PROFILE: profileDirectory,
      TAURI_WEBDRIVER_PORT: String(port),
    },
    stdio: "inherit",
  });
  appExit = new Promise((resolve) => {
    app.once("error", resolve);
    app.once("exit", (code, signal) =>
      resolve(new Error(`Pixierge exited (${code ?? signal})`)),
    );
  });

  async function waitForDriver() {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const response = await fetch(`http://127.0.0.1:${port}/status`, {
        signal: AbortSignal.timeout(500),
      }).catch(() => null);
      if (response?.ok && (await response.json()).value.ready) return;
      await delay(200);
    }
    throw new Error("Pixierge WebDriver did not become ready");
  }

  await Promise.race([
    waitForDriver(),
    appExit.then((error) => {
      throw error;
    }),
  ]);
  browser = await remote({
    hostname: "127.0.0.1",
    port,
    path: "/",
    capabilities: { browserName: "tauri" },
    logLevel: "error",
    connectionRetryCount: 0,
    connectionRetryTimeout: 10_000,
    waitforTimeout: 10_000,
  });
}

async function stop() {
  try {
    // Cleanup must never hang the suite: race each wait against a short
    // timeout so a stuck session/exit still lets the run finish.
    await Promise.race([browser?.deleteSession(), delay(5_000)]).catch(
      () => undefined,
    );
  } finally {
    app?.kill();
    await Promise.race([appExit, delay(5_000)]).catch(() => undefined);
    browser = app = appExit = undefined;
  }
}

async function click(selector, description) {
  const element = await browser.$(selector);
  await element.waitForDisplayed();
  console.log(description);
  if (watch) await delay(1_500);
  await element.click();
}

async function openNestedFolder() {
  await click('button[title="Trips"]', "Opening Trips");
  await click(`button[title="${folderName}"]`, "Opening the long-named folder");
}

async function capture(name) {
  await browser.waitUntil(
    () =>
      browser.execute(
        () =>
          !document.querySelector(
            '.catalog-banner[role="status"]:not(:has(.catalog-banner-actions))',
          ) && document.fonts.status === "loaded",
      ),
    { timeoutMsg: "The catalog notice or fonts did not settle" },
  );
  const actual = Buffer.from(await browser.takeScreenshot(), "base64");
  const { width, height } = PNG.sync.read(actual);
  if (allowNon2x && !(width === 2560 && height === 1600)) {
    console.log(
      `SKIP visual baseline capture ${name}: captured ${width}x${height} (expected 2560x1600 at 2x display scale); stored for artifacts only`,
    );
    snapshots.set(name, actual);
    skippedSnapshots.add(name);
    return;
  }
  assert.deepEqual(
    [width, height],
    [2560, 1600],
    "Expected a 1280 × 800 macOS webview at 2× display scale",
  );
  snapshots.set(name, actual);
}

async function compareSnapshots(artifactDirectory) {
  const failures = [];
  if (updateBaselines) await mkdir(baselineDirectory, { recursive: true });
  for (const [name, actual] of snapshots) {
    const baseline = new URL(`${name}.png`, baselineDirectory);
    await writeFile(join(artifactDirectory, `${name}.actual.png`), actual);
    if (skippedSnapshots.has(name)) {
      console.log(
        `SKIP visual baseline comparison: ${name} (non-2x capture; baseline left untouched)`,
      );
      continue;
    }
    if (updateBaselines) {
      await writeFile(baseline, actual);
      console.log(`BASELINE UPDATED: ${name}`);
      continue;
    }
    const expected = await readFile(baseline);
    const before = PNG.sync.read(expected);
    const after = PNG.sync.read(actual);
    const diff = new PNG({ width: after.width, height: after.height });
    const changed = pixelmatch(
      before.data,
      after.data,
      diff.data,
      after.width,
      after.height,
      { threshold: 0.1 },
    );
    if (changed > 0) {
      const diffPath = join(artifactDirectory, `${name}.diff.png`);
      await writeFile(diffPath, PNG.sync.write(diff));
      failures.push(`${name}: ${changed} changed pixels (${diffPath})`);
    } else {
      console.log(`PASS visual: ${name}`);
    }
  }
  assert.equal(failures.length, 0, failures.join("\n"));
}

try {
  const nested = join(fixture, "Trips", folderName);
  await mkdir(join(nested, "Empty album"), { recursive: true });
  await copyFile(
    new URL("../apps/desktop/e2e/fixtures/red-preview.png", import.meta.url),
    join(nested, filename),
  );
  await mkdir(artifactRoot, { recursive: true });
  const artifactDirectory = await mkdtemp(
    join(fileURLToPath(artifactRoot), "run-"),
  );
  console.log(`Visual artifacts: ${artifactDirectory}`);

  await launch(fixture);
  await click("button=Add your first folder", "Importing Smoke Library");
  await openNestedFolder();
  const imageTile = await browser.$(openImage);
  await imageTile.waitForDisplayed();
  await (
    await browser.$("p=Import finished. 1 images added.")
  ).waitForDisplayed();
  await browser.waitUntil(
    () =>
      browser.execute((selector) => {
        const thumbnail = document.querySelector(selector + " img");
        return thumbnail?.complete && thumbnail.naturalWidth > 0;
      }, openImage),
    { timeoutMsg: "The indexed thumbnail did not decode" },
  );
  await capture("nested-folder");
  await click(openImage, "Opening the long-named image");
  await browser.waitUntil(
    () =>
      browser.execute(() => {
        const image = document.querySelector("img.full-image");
        if (
          !image?.src.startsWith("blob:") ||
          !image.complete ||
          image.naturalWidth !== 256 ||
          image.naturalHeight !== 160 ||
          getComputedStyle(image).opacity !== "1"
        )
          return false;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 1;
        const context = canvas.getContext("2d");
        context.drawImage(image, -128, -80);
        const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
        return red === 255 && green === 0 && blue === 0 && alpha === 255;
      }),
    { timeoutMsg: "The viewer did not display the opaque red fixture" },
  );
  assert.ok((await stat(join(profile, "data", "catalog.sqlite3"))).size > 0);
  await capture("preview");
  console.log("PASS: Import, nested folders, and red image preview");
  if (watch) await delay(3_000);
  await stop();

  console.log("Relaunching Pixierge with the same catalog");
  await launch();
  await openNestedFolder();
  await click('button[title="Empty album"]', "Opening the empty album");
  await (await browser.$("h2=No images in this folder")).waitForDisplayed();
  await capture("empty-folder");
  await click(
    `button[aria-label^="${folderName} "]`,
    "Returning to the populated folder",
  );
  await (await browser.$(openImage)).waitForDisplayed();
  console.log(
    "PASS: Relaunch restored the library and empty-folder navigation",
  );
  if (watch) await delay(3_000);

  await compareSnapshots(artifactDirectory);
  await stop();

  // PX-03-T03 scoped search smoke on a second isolated profile/fixture so the
  // existing screenshot baselines and their fixture stay untouched.
  profile2 = await mkdtemp(
    join(await realpath(tmpdir()), "pixierge-e2e-search-"),
  );
  const searchFixture = join(profile2, "Search Library");
  for (const relative of [
    "Trips/2024/Shared Photo.png",
    "Trips/Archive/Shared Photo.png",
    "Outside/Shared Photo.png",
  ]) {
    const target = join(searchFixture, relative);
    await mkdir(join(target, ".."), { recursive: true });
    await copyFile(
      new URL("../apps/desktop/e2e/fixtures/red-preview.png", import.meta.url),
      target,
    );
  }
  await launch(searchFixture, profile2);
  await click("button=Add your first folder", "Importing Search Library");
  await click('button[title="Trips"]', "Opening Trips for search");
  await (
    await browser.$("p=Import finished. 3 images added.")
  ).waitForDisplayed();
  await (await browser.$("h1=Trips")).waitForDisplayed();

  const setQuery = async (value) => {
    const input = await browser.$(".header-search input");
    await input.waitForDisplayed();
    await input.click();
    await input.setValue(value);
  };
  const waitFor = async (description, predicate, timeout = 8000, ...args) => {
    await browser.waitUntil(() => browser.execute(predicate, ...args), {
      timeout,
      timeoutMsg: description,
    });
  };
  const screenshot = async (name) => {
    const bytes = Buffer.from(await browser.takeScreenshot(), "base64");
    await writeFile(join(artifactDirectory, `${name}.png`), bytes);
  };

  await setQuery("Shared");
  await waitFor("two duplicate-name matches in Trips", () => {
    const scope = document.querySelector('[data-testid="search-scope"]');
    return (
      scope?.textContent?.includes("2 matches") &&
      document.querySelectorAll("[data-search-result-id]").length === 2
    );
  });
  const scoped = await browser.execute(() => {
    const cards = Array.from(
      document.querySelectorAll("[data-search-result-id]"),
    );
    return {
      ids: cards.map((card) => card.getAttribute("data-search-result-id")),
      trails: cards.map((card) =>
        Array.from(
          card.querySelectorAll("nav button, nav .folder-breadcrumb-current"),
        ).map((node) => node.textContent),
      ),
    };
  });
  assert.equal(
    new Set(scoped.ids).size,
    2,
    "duplicate filenames keep distinct IDs",
  );
  assert.ok(
    scoped.trails.every(
      (trail) => trail.includes("2024") || trail.includes("Archive"),
    ),
    "both results belong to the Trips subtree",
  );
  assert.ok(
    scoped.trails.every((trail) => !trail.includes("Outside")),
    "outside the selected subtree is excluded",
  );
  await screenshot("search-results");

  await setQuery('folder:"Trips/20*" Shared');
  const wildcardQuery = 'folder:"Trips/20*" Shared';
  await waitFor("wildcard folder filter narrows to 2024", () => {
    const scope = document.querySelector('[data-testid="search-scope"]');
    const cards = Array.from(
      document.querySelectorAll("[data-search-result-id]"),
    );
    return (
      scope?.textContent?.includes("1 match") &&
      cards.length === 1 &&
      cards[0].textContent?.includes("2024")
    );
  });
  await screenshot("search-wildcard");

  const clickedId = await browser.execute(() => {
    const card = Array.from(
      document.querySelectorAll("[data-search-result-id]"),
    ).find((entry) => entry.textContent?.includes("2024"));
    return card?.getAttribute("data-search-result-id") ?? null;
  });
  assert.ok(clickedId, "the clicked search card has an exact item id");
  const clicked = await browser.execute(() => {
    const card = Array.from(
      document.querySelectorAll("[data-search-result-id]"),
    ).find((entry) => entry.textContent?.includes("2024"));
    const target = Array.from(card?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "2024",
    );
    target?.click();
    return Boolean(target);
  });
  assert.equal(clicked, true, "the 2024 destination breadcrumb was actionable");
  await waitFor(
    "destination reveal focused the exact photo by id",
    (id) => {
      const active = document.activeElement;
      return (
        active?.classList.contains("image-tile") &&
        active.getAttribute("data-item-id") === id &&
        active.getAttribute("aria-label") === "Open Shared Photo.png" &&
        active.getAttribute("aria-pressed") === null &&
        active.getBoundingClientRect().width > 0
      );
    },
    8000,
    clickedId,
  );
  const inputCleared = await browser.execute(
    () => document.querySelector(".header-search input")?.value === "",
  );
  assert.equal(inputCleared, true, "opening the destination clears search");
  const backVisible = await (
    await browser.$(".back-to-search button")
  ).isDisplayed();
  assert.equal(backVisible, true, "Back to search is offered after reveal");
  await screenshot("search-reveal");

  await click(".back-to-search button", "Returning to the original search");
  await waitFor(
    "Back to search restores wildcard query, scope and exact result",
    (id, query) => {
      const active = document.activeElement;
      const input = document.querySelector(".header-search input");
      const scope = document.querySelector('[data-testid="search-scope"]');
      const results = document.querySelector(".search-results");
      if (!active || !results) return false;
      const rect = active.getBoundingClientRect();
      const view = results.getBoundingClientRect();
      return (
        input?.value === query &&
        scope?.textContent?.includes("1 match") &&
        active
          .closest("[data-search-result-id]")
          ?.getAttribute("data-search-result-id") === id &&
        rect.width > 0 &&
        rect.top >= view.top - 1 &&
        rect.bottom <= view.bottom + 1
      );
    },
    8000,
    clickedId,
    wildcardQuery,
  );
  await screenshot("search-restored");

  // Missing-photo path through the native host: open the destination, remove
  // the item and bump the catalog revision, then return to search.
  const reopened = await browser.execute(() => {
    const card = document.querySelector(
      `[data-search-result-id="${document.activeElement?.closest("[data-search-result-id]")?.getAttribute("data-search-result-id")}"]`,
    );
    const target = Array.from(card?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "2024",
    );
    target?.click();
    return Boolean(target);
  });
  assert.equal(
    reopened,
    true,
    "the restored result can open its destination again",
  );
  await waitFor(
    "destination reopened before removal",
    (id) => {
      const active = document.activeElement;
      return (
        active?.classList.contains("image-tile") &&
        active.getAttribute("data-item-id") === id
      );
    },
    8000,
    clickedId,
  );
  const sqlite = spawnSync(
    "sqlite3",
    [
      join(profile2, "data", "catalog.sqlite3"),
      `PRAGMA busy_timeout=5000; DELETE FROM items WHERE uuid='${clickedId}'; UPDATE sources SET revision = revision + 1 WHERE id = 1;`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(sqlite.status, 0, sqlite.stderr || "catalog mutation succeeded");
  await click(".back-to-search button", "Returning after the photo is removed");
  await waitFor(
    "missing photo keeps refreshed search and focuses the field",
    () => {
      const active = document.activeElement;
      const announcement = document.querySelector(
        '[data-testid="search-announcement"]',
      );
      const scope = document.querySelector('[data-testid="search-scope"]');
      return (
        active?.matches(".header-search input") &&
        announcement?.textContent?.includes(
          "This photo is no longer in the search results.",
        ) &&
        Boolean(scope?.textContent?.includes("0 matches"))
      );
    },
    8000,
  );
  await screenshot("search-missing");

  // Missing destination photo on the native host: search the remaining
  // duplicate, remove it while the result card is still displayed, then try
  // to open its destination. The exact id must not be substituted by name and
  // the folder must stay visible with explicit feedback.
  await setQuery("Shared");
  await waitFor(
    "remaining Shared result is shown",
    () => {
      const scope = document.querySelector('[data-testid="search-scope"]');
      const cards = Array.from(
        document.querySelectorAll("[data-search-result-id]"),
      );
      return scope?.textContent?.includes("1 match") && cards.length === 1;
    },
    8000,
  );
  const archiveId = await browser.execute(() => {
    const card = document.querySelector("[data-search-result-id]");
    return card?.getAttribute("data-search-result-id") ?? null;
  });
  assert.ok(archiveId, "remaining result has an exact item id");
  const sqliteMissing = spawnSync(
    "sqlite3",
    [
      join(profile2, "data", "catalog.sqlite3"),
      `PRAGMA busy_timeout=5000; DELETE FROM items WHERE uuid='${archiveId}'; UPDATE sources SET revision = revision + 1 WHERE id = 1;`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(
    sqliteMissing.status,
    0,
    sqliteMissing.stderr || "missing-destination catalog mutation succeeded",
  );
  const clickedMissingDestination = await browser.execute(() => {
    const card = document.querySelector("[data-search-result-id]");
    const target = Array.from(card?.querySelectorAll("button") ?? []).find(
      (button) => button.textContent === "Archive",
    );
    target?.click();
    return Boolean(target);
  });
  assert.equal(
    clickedMissingDestination,
    true,
    "the missing photo's destination breadcrumb was actionable",
  );
  await waitFor(
    "missing destination stays in the folder with explicit feedback",
    (id) => {
      const heading = Array.from(document.querySelectorAll("h1, h2")).find(
        (entry) => entry.textContent?.trim() === "Archive",
      );
      const alert = document.querySelector('[role="alert"]');
      const active = document.activeElement;
      return (
        Boolean(heading) &&
        Boolean(
          alert?.textContent?.includes(
            "That photo is no longer in this folder.",
          ),
        ) &&
        active?.getAttribute("data-item-id") !== id
      );
    },
    8000,
    archiveId,
  );
  await screenshot("search-missing-destination");
  console.log(
    "PASS: Scoped search, wildcard, exact ID reveal, Back to search and missing photos on native host",
  );

  // PX-18-T01 AC03: catalog rebuild and recovery flow scenario.
  profile3 = await mkdtemp(
    join(await realpath(tmpdir()), "pixierge-e2e-recovery-"),
  );
  const recoveryStore = join(profile3, "data", "catalog.sqlite3");

  // Launch with empty profile3 to establish initial store
  await launch(undefined, profile3);
  await (await browser.$("button=Add your first folder")).waitForDisplayed();
  await stop();

  // Verify store exists before corrupting
  assert.ok(
    (await stat(recoveryStore)).size > 0,
    "initial catalog.sqlite3 was created",
  );

  // Remove sidecars and corrupt the store
  await rm(recoveryStore + "-wal", { force: true });
  await rm(recoveryStore + "-shm", { force: true });
  const corruptBytes = Buffer.from("not a sqlite database\n");
  await writeFile(recoveryStore, corruptBytes);
  console.log("Corrupted catalog store");

  // Relaunch to trigger recovery state
  await launch(undefined, profile3);
  await (await browser.$("h2=The library store is damaged")).waitForDisplayed();
  await screenshot("catalog-recovery");
  console.log("PASS: Recovery state detected and captured");

  // Click rebuild button and wait for empty library state
  await click("button=Start a new library", "Rebuilding catalog");
  await (await browser.$("button=Add your first folder")).waitForDisplayed();
  await delay(1000);

  // Verify no error panel remains
  const errorPanel = await browser.execute(() =>
    document.querySelector(".state-panel[role='alert']"),
  );
  assert.equal(errorPanel, null, "recovery error panel cleared after rebuild");
  console.log("PASS: Catalog rebuild completed, library is usable");

  // Verify on-disk recovery
  const entries = await readdir(join(profile3, "data"));
  const backupFile = entries.find(
    (name) => name.startsWith("catalog.corrupt-") && name.endsWith(".sqlite3"),
  );
  assert.ok(backupFile, "corrupt backup file was created");

  const backupPath = join(profile3, "data", backupFile);
  const backupContent = await readFile(backupPath);
  assert.deepEqual(
    backupContent,
    corruptBytes,
    "backup preserves exact corrupt bytes",
  );

  const freshStore = await stat(recoveryStore);
  assert.ok(freshStore.size > 0, "new catalog.sqlite3 exists and is non-empty");

  const quickCheck = spawnSync(
    "sqlite3",
    [recoveryStore, "PRAGMA quick_check(1);"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(
    quickCheck.status,
    0,
    quickCheck.stderr || "new store passes PRAGMA quick_check",
  );
  assert.ok(
    quickCheck.stdout.includes("ok"),
    "quick_check returns ok for new store",
  );
  console.log("PASS: Corrupt store preserved and fresh valid store created");

  // Relaunch once more to confirm clean startup
  await stop();
  await launch(undefined, profile3);
  await (await browser.$("button=Add your first folder")).waitForDisplayed();
  const recoveryHeading = await browser.execute(() =>
    Array.from(document.querySelectorAll("h2")).find(
      (h) => h.textContent?.trim() === "The library store is damaged",
    ),
  );
  assert.ok(
    recoveryHeading === null || recoveryHeading === undefined,
    "no recovery heading after clean relaunch",
  );
  console.log("PASS: Clean startup after catalog rebuild");
} catch (error) {
  if (browser) {
    const screen = await browser
      .execute(() => document.body.innerText)
      .catch(() => "Unavailable");
    console.error("Pixierge window at failure:\n" + screen);
  }
  throw error;
} finally {
  try {
    await stop();
  } finally {
    await rm(profile, { recursive: true, force: true });
    if (profile2) await rm(profile2, { recursive: true, force: true });
    if (profile3) await rm(profile3, { recursive: true, force: true });
  }
}

// A fully successful run exits explicitly even if the WebDriver client leaves
// an open handle. Errors still propagate and exit nonzero; profiles were
// removed in the finally block above.
process.exit(0);
