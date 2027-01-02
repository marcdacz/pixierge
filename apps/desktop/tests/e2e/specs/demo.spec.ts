import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
test("RecordStorybookDemo_FixedJourney_CapturesArtifacts", async ({
  browser,
}) => {
  test.setTimeout(90000);
  const directory = "../../.devloop/frontend-shell/evidence";
  await mkdir(`${directory}/video`, { recursive: true });
  const scenes: { caption: string; timeMs: number }[] = [];
  await writeFile(
    `${directory}/demo-manifest.json`,
    JSON.stringify(
      {
        status: "capture planned",
        scope: "Promoted frontend and theme controls",
        scenarios: [
          "Undo an open copy",
          "Move failure and retry",
          "Compact nested folders",
          "Photo-only view",
          "Mobile folder navigation",
        ],
        video: "frontend-shell.webm",
      },
      null,
      2,
    ),
  );
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    recordVideo: {
      dir: `${directory}/video`,
      size: { width: 1280, height: 900 },
    },
  });
  const page = await context.newPage();
  const video = page.video()!;
  const start = Date.now();
  async function scene(caption: string) {
    scenes.push({ caption, timeMs: Date.now() - start });
    await page.evaluate((text) => {
      document.querySelector("#demo-caption")?.remove();
      const label = document.createElement("div");
      label.id = "demo-caption";
      label.textContent = text;
      label.style.cssText =
        "position:fixed;bottom:8px;right:8px;z-index:1000;background:#161528;color:#f6f4fb;border:1px solid #b8b3c7;padding:8px 12px;font:14px system-ui;pointer-events:none;max-width:360px";
      document.body.append(label);
    }, caption);
    await page.waitForTimeout(900);
  }
  await page.goto("http://127.0.0.1:5174");
  await scene("Pixierge opens as a standalone app with your local library");
  await expect(
    page.getByRole("heading", { name: "A home for your images" }),
  ).toBeVisible();
  await page
    .locator('input[type="file"]')
    .setInputFiles(resolve("storybook-public/photos"));
  await expect(page.getByText("24 images", { exact: true })).toBeVisible();
  const firstIndex = Number(
    await page
      .getByRole("button", { name: "Open 0-full.jpg", exact: true })
      .getAttribute("data-index"),
  );
  const nextName = await page
    .locator(`.image-tile[data-index="${firstIndex + 1}"]`)
    .getAttribute("title");
  await scene("Local folder import uses the approved media-browser components");
  await page
    .getByRole("button", { name: "Open 0-full.jpg", exact: true })
    .click();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(page.getByText("125%", { exact: true })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog")).toHaveAccessibleName(
    `Image viewer: ${nextName}`,
  );
  await page.waitForTimeout(900);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(page.getByText("24 images", { exact: true })).toBeVisible();
  await scene(
    "Theme toggle beside Notifications preserves the current library",
  );
  await page.screenshot({ path: `${directory}/app-light.png` });
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Switch to dark theme" }),
  ).toBeVisible();
  await scene("The app remembers the theme after reload");
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--single-image&args=selectionPreview:true&viewMode=story",
  );
  await scene("Copy an image, then open the copy");
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByRole("button", { name: "Copy here" }).click();
  await page
    .getByRole("button", {
      name: "Open Alpine morning 01 copy.jpg",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("dialog", { name: /Image viewer/ }),
  ).toBeVisible();
  await scene("Undo closes the removed copy safely");
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("1 image", { exact: true })).toBeVisible();
  await page.waitForTimeout(900);
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--selection-recovery&viewMode=story",
  );
  await scene("Move preserves selection when the first attempt fails");
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await page.getByRole("combobox").selectOption("coast");
  await page.getByRole("button", { name: "Move here" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.waitForTimeout(1100);
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status")).toContainText("moved to Coast");
  await scene("Retry succeeds against the selected destination");
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--eight-level-folders&viewMode=story",
  );
  await scene("Browse eight folder levels without shifting the logo");
  await page.getByRole("button", { name: "Originals 6", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Originals" })).toBeVisible();
  await page.getByRole("button", { name: "Collapse folders" }).click();
  await page
    .getByRole("button", { name: "Hide filenames", exact: true })
    .click();
  await scene("Collapsible folders and photo-only mode reclaim space");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(
    page.getByRole("heading", { name: "Originals", exact: true }),
  ).toBeVisible();
  await scene(
    "The same theme control works in Storybook without losing navigation",
  );
  await page.screenshot({ path: `${directory}/desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await scene("Mobile folder switching retains the nested hierarchy");
  await page.getByRole("button", { name: "Switch folder: Originals" }).click();
  await expect(
    page.getByRole("navigation", { name: "Choose folder" }),
  ).toBeVisible();
  await page.screenshot({ path: `${directory}/mobile.png` });
  await page.waitForTimeout(1500);
  await context.close();
  await copyFile(await video.path(), `${directory}/frontend-shell.webm`);
  await writeFile(
    `${directory}/demo-manifest.json`,
    JSON.stringify(
      {
        status: "captured; playback inspection pending",
        scope: "Promoted frontend and theme controls",
        video: "frontend-shell.webm",
        scenes,
      },
      null,
      2,
    ),
  );
});
