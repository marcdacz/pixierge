import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  copyFile,
  readFile,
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
let app;
let appExit;
let browser;

async function launch(selectedFolder) {
  const port = await reservePort();
  const binary = new URL("debug/pixierge-desktop", targetDir);
  const env = { ...process.env };
  delete env.PIXIERGE_E2E_FIXTURE;
  if (selectedFolder) env.PIXIERGE_E2E_FIXTURE = selectedFolder;
  app = spawn(fileURLToPath(binary), {
    env: {
      ...env,
      PIXIERGE_E2E_PROFILE: profile,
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
    await browser?.deleteSession();
  } finally {
    app?.kill();
    await appExit;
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
  }
}
