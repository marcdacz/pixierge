import { test, expect } from "@playwright/test";
import { checkAccessibility } from "../support/accessibility";
const story = (name: string) =>
  `/iframe.html?id=milestone-1-media-browser--${name}&viewMode=story`;
test("ResizeViewport_MobileNavigation_SwitchesAtDesktopMinimumWidth", async ({
  page,
}) => {
  await page.setViewportSize({ width: 641, height: 800 });
  await page.goto(story("browse"));
  await expect(page.locator(".sidebar")).toBeVisible();
  await page.setViewportSize({ width: 640, height: 800 });
  await expect(page.locator(".sidebar")).toBeHidden();
  await expect(
    page.getByRole("button", { name: /Switch folder:/ }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
test("ResizeAcrossWidths_BreadcrumbsAndFolderCards_HoldApprovedLayout", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(story("browse"));
  const path = page.getByRole("navigation", { name: "Folder path" });
  await expect(path).toContainText("Field notes");
  const tile = page.getByRole("button", { name: "Alpine 24 images" });
  await expect(tile).toBeVisible();
  expect(await tile.evaluate((node) => getComputedStyle(node).minHeight)).toBe(
    "56px",
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  await tile.click();
  await page.getByRole("button", { name: "2026 6 images" }).click();
  await page.getByRole("button", { name: "December 6 images" }).click();
  await page.getByRole("button", { name: "Camp 6 images" }).click();
  const more = page.getByRole("button", { name: "Show 2 hidden folders" });
  await expect(more).toBeVisible();
  await path.getByRole("button", { name: "Field notes" }).focus();
  await page.keyboard.press("Tab");
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("dialog", { name: "Hidden folders" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("dialog", { name: "Hidden folders" }),
  ).toHaveCount(0);
  expect(await more.evaluate((node) => document.activeElement === node)).toBe(
    true,
  );

  await more.focus();
  await page.keyboard.press("Space");
  const hidden = page.getByRole("dialog", { name: "Hidden folders" });
  await expect(hidden).toBeVisible();
  await hidden.getByRole("button", { name: "Alpine" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Alpine" })).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Folder path" }),
  ).toBeFocused();
  await page
    .getByRole("navigation", { name: "Folder path" })
    .getByRole("button", { name: "Field notes" })
    .focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "Field notes" }),
  ).toBeVisible();
  await expect(
    page.getByRole("navigation", { name: "Folder path" }),
  ).toBeFocused();

  await page.goto(story("long-folder-name"));
  const longTitle = page.locator(".title-row h1");
  await expect(longTitle).toContainText("hand-written index");
  const metrics = await longTitle.evaluate((node) => {
    const title = node as HTMLElement;
    const tools = document.querySelector(".toolbar-tools") as HTMLElement;
    return {
      overflow: getComputedStyle(title).textOverflow,
      clipped: title.scrollWidth > title.clientWidth,
      titleRight: title.getBoundingClientRect().right,
      toolsLeft: tools.getBoundingClientRect().left,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  expect(metrics.overflow).toBe("ellipsis");
  expect(metrics.clipped).toBe(true);
  expect(metrics.titleRight).toBeLessThan(metrics.toolsLeft);
  expect(metrics.pageOverflow).toBe(0);

  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto(story("long-folder-name"));
  const mid = await page.locator(".title-row h1").evaluate((node) => {
    const title = node as HTMLElement;
    const tools = document.querySelector(".toolbar-tools") as HTMLElement;
    return {
      clipped: title.scrollWidth > title.clientWidth,
      titleRight: title.getBoundingClientRect().right,
      toolsLeft: tools.getBoundingClientRect().left,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    };
  });
  expect(mid.clipped).toBe(true);
  expect(mid.titleRight).toBeLessThan(mid.toolsLeft);
  expect(mid.pageOverflow).toBe(0);

  await page.goto(story("many-child-folders"));
  const strip = page.getByRole("group", { name: "Subfolders in Field notes" });
  await expect(strip.locator(".folder-tile")).toHaveCount(12);
  await expect(strip).toContainText("Showing the first 12 subfolders");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(story("many-child-folders"));
  const bounded = await page.locator(".folder-strip").evaluate((node) => ({
    overflowY: getComputedStyle(node).overflowY,
    scrollHeight: node.scrollHeight,
    clientHeight: node.clientHeight,
    maxHeight: getComputedStyle(node).maxHeight,
  }));
  expect(bounded.overflowY).toBe("auto");
  expect(bounded.scrollHeight).toBeGreaterThan(bounded.clientHeight);
  expect(bounded.maxHeight).toBe("211px");

  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(story("browse"));
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(story("browse"));
  const columns = await page
    .locator(".folder-tiles")
    .evaluate(
      (node) => getComputedStyle(node).gridTemplateColumns.split(" ").length,
    );
  expect(columns).toBe(2);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  const cardGap = await page.evaluate(() => {
    const strip = document
      .querySelector(".folder-strip")!
      .getBoundingClientRect();
    const grid = document
      .querySelector(".grid-scroll")!
      .getBoundingClientRect();
    return Math.round(grid.top - strip.bottom);
  });
  expect(cardGap).toBe(12);

  for (const width of [640, 390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(story("long-folder-name"));
    const trigger = page.getByRole("button", { name: /^Switch folder:/ });
    const label = page.locator(".folder-switch-name");
    const mobileTitle = await label.evaluate((node) => ({
      overflow: getComputedStyle(node).textOverflow,
      clipped: node.scrollWidth > node.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - innerWidth,
    }));
    expect(mobileTitle.overflow).toBe("ellipsis");
    expect(mobileTitle.clipped).toBe(true);
    expect(mobileTitle.pageOverflow).toBe(0);
    expect(await trigger.getAttribute("aria-label")).toContain(
      "hand-written index",
    );
  }
});

test("TriggerUndo_CopiedImageAndSelection_SafelyRemovesAndClears", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(story("single-image") + "&args=selectionPreview:true");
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
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(
    page.locator(".browser-toolbar .title-row > span"),
  ).toContainText("1 image");
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "Select all" }).click();
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByRole("button", { name: "Copy here" }).click();
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page
    .getByRole("button", {
      name: "Select Alpine morning 01 copy.jpg",
      exact: true,
    })
    .click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(page.getByRole("heading", { name: /selected/ })).toHaveCount(0);
  expect(errors).toEqual([]);
});
test("MoveItems_DestinationDialog_LocksAndPreservesFocus", async ({ page }) => {
  await page.goto(story("selection-recovery"));
  await page.getByRole("button", { name: "Move", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const target = dialog.getByRole("combobox");
  await target.selectOption("coast");
  await dialog.getByRole("button", { name: "Move here" }).click();
  await expect(target).toBeDisabled();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(target).toBeEnabled();
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press("Tab");
    expect(
      await dialog.evaluate((node) => node.contains(document.activeElement)),
    ).toBe(true);
  }
  await checkAccessibility(page);
  await dialog.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByRole("status")).toContainText("moved to Coast");
});
test("NavigateWindowedGrid_KeyboardAndSpaceControls_PreserveFocus", async ({
  page,
}) => {
  await page.goto(story("ten-thousand-images"));
  const grid = page.getByRole("region", { name: "Images" });
  await grid.getByRole("button").first().focus();
  await page.keyboard.press("End");
  await expect(
    page.getByRole("button", { name: /Open Into the green 834/ }),
  ).toBeFocused();
  expect(await grid.locator(".image-tile").count()).toBeLessThan(80);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("ArrowLeft");
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(page.getByText("125%", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: /Open Forest companions 834/ }),
  ).toBeFocused();
  const brandX = await page
    .locator(".brand")
    .evaluate((node) => node.getBoundingClientRect().x);
  await page.getByRole("button", { name: "Collapse folders" }).click();
  expect(
    await page
      .locator(".brand")
      .evaluate((node) => node.getBoundingClientRect().x),
  ).toBe(brandX);
  await page
    .getByRole("button", { name: "Hide filenames", exact: true })
    .click();
  await expect(grid.locator(".image-name")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(
    page.getByRole("button", { name: "Switch folder: Field notes" }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
});
test("ExerciseMobileControls_FoldersSearchAndNotifications_HandleTouchAndFocus", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.goto(story("eight-level-folders"));
  await page
    .getByRole("button", { name: "Switch folder: Field notes" })
    .click();
  await page.getByRole("button", { name: "Originals 6", exact: true }).click();
  const switcher = page.getByRole("button", {
    name: "Switch folder: Originals",
  });
  await expect(switcher).toBeFocused();
  await page.getByRole("searchbox").fill("no-match");
  await expect(
    page.getByRole("heading", { name: "No matching images" }),
  ).toBeVisible();
  await page
    .getByRole("search", { name: "Current folder search" })
    .getByRole("button", { name: "Clear search" })
    .click();
  const tile = page.getByRole("button", {
    name: "Open Woodland 01.jpg",
    exact: true,
  });
  await tile.dispatchEvent("pointerdown", {
    pointerType: "touch",
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  await tile.dispatchEvent("pointercancel", { pointerType: "touch" });
  await page.waitForTimeout(550);
  await expect(page.getByRole("heading", { name: /selected/ })).toHaveCount(0);
  await page
    .getByRole("button", { name: "Notifications", exact: true })
    .click();
  await checkAccessibility(page);
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Notifications", exact: true }),
  ).toBeFocused();
  await page.setViewportSize({ width: 320, height: 740 });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await context.close();
});
for (const [storySlug, targetName] of [
  ["browse", "Browse"],
  ["first-folder", "FirstFolder"],
  ["reading-folder", "ReadingFolder"],
  ["unavailable-folder", "UnavailableFolder"],
  ["broken-image", "BrokenImage"],
  ["light-theme", "LightTheme"],
  ["selection", "Selection"],
  ["photos-only", "PhotosOnly"],
  ["search-no-results", "SearchNoResults"],
]) {
  test(`CheckAccessibility_${targetName}_NoViolations`, async ({ page }) => {
    await page.goto(story(storySlug));
    await expect(page.locator(".pixierge")).toBeVisible();
    await checkAccessibility(page);
  });
}
for (const [id, contractTarget] of [
  ["components-folder-tree--browse", "FolderTreeBrowse"],
  ["components-folder-tree--busy", "FolderTreeBusy"],
  ["components-search--search", "SearchSearch"],
  ["components-search--disabled", "SearchDisabled"],
  ["components-selection-actions--selected", "SelectionActionsSelected"],
  ["components-selection-actions--no-selection", "SelectionActionsNoSelection"],
  [
    "components-selection-actions--destination-pending",
    "SelectionActionsDestinationPending",
  ],
  ["components-selection-actions--retry", "SelectionActionsRetry"],
  ["components-image-viewer--browse", "ImageViewerBrowse"],
  ["components-image-viewer--unavailable", "ImageViewerUnavailable"],
]) {
  test(`VerifyComponentContract_${contractTarget}_MatchesContract`, async ({
    page,
  }) => {
    await page.goto(`/iframe.html?id=${id}&viewMode=story`);
    await expect(page.locator(".pixierge")).toBeVisible();
    if (id === "components-folder-tree--browse")
      await expect(
        page.getByRole("button", { name: "Originals 6" }),
      ).toHaveAttribute("aria-current", "page");
    if (id === "components-search--search")
      await expect(page.getByRole("searchbox")).toBeFocused();
    await expect(page.locator("#error-message")).not.toBeVisible();
    await checkAccessibility(page);
  });
}
test("ReplaceThumbnailSource_FailedThumbnail_VisiblyRecovers", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=components-image-grid--thumbnail-recovery&viewMode=story",
  );
  await expect(page.getByText("Preview unavailable")).toBeVisible();
  await page.getByRole("button", { name: "Replace thumbnail source" }).click();
  await expect(page.getByText("Preview unavailable")).toHaveCount(0);
  await expect
    .poll(() =>
      page
        .locator(".thumbnail img")
        .evaluate((img: HTMLImageElement) => img.naturalWidth),
    )
    .toBeGreaterThan(0);
});
test("VerifyAccessibility_LightSelectionAndNarrowLayout_RetainsControls", async ({
  page,
}) => {
  await page.goto(story("selection") + "&args=theme:light");
  await checkAccessibility(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(page.getByRole("heading", { name: "4 selected" })).toBeVisible();
  await checkAccessibility(page);
});
