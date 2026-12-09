import { test, expect } from "@playwright/test";
import { checkAccessibility } from "./accessibility";
const story = (name: string) =>
  `/iframe.html?id=milestone-1-media-browser--${name}&viewMode=story`;
test("mobile navigation appears at the desktop minimum width", async ({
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
test("undo safely removes an active copied image and clears a later selection", async ({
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
  await expect(page.getByText("1 image", { exact: true })).toBeVisible();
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
test("locks destination during a pending action and preserves native dialog focus", async ({
  page,
}) => {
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
test("windowed keyboard navigation and responsive space controls preserve focus", async ({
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
test("mobile eight-level folders, search, notifications and touch cancellation", async ({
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
for (const name of [
  "browse",
  "first-folder",
  "reading-folder",
  "unavailable-folder",
  "broken-image",
  "light-theme",
  "selection",
  "photos-only",
  "search-no-results",
]) {
  test(`accessibility: ${name}`, async ({ page }) => {
    await page.goto(story(name));
    await expect(page.locator(".pixierge")).toBeVisible();
    await checkAccessibility(page);
  });
}
for (const id of [
  "components-folder-tree--browse",
  "components-folder-tree--busy",
  "components-search--search",
  "components-search--disabled",
  "components-selection-actions--selected",
  "components-selection-actions--no-selection",
  "components-selection-actions--destination-pending",
  "components-selection-actions--retry",
  "components-image-viewer--browse",
  "components-image-viewer--unavailable",
]) {
  test(`component contract: ${id}`, async ({ page }) => {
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
test("thumbnail source replacement visibly recovers a failed preview", async ({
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
test("light selection and narrow layouts retain accessible controls", async ({
  page,
}) => {
  await page.goto(story("selection") + "&args=theme:light");
  await checkAccessibility(page);
  await page.setViewportSize({ width: 320, height: 740 });
  await expect(page.getByRole("heading", { name: "4 selected" })).toBeVisible();
  await checkAccessibility(page);
});
