import { test, expect } from "@playwright/test";
import { resolve } from "node:path";
import { checkAccessibility } from "../support/accessibility";
const app =
  process.env.PX_APP_URL ??
  `http://127.0.0.1:${process.env.PX_APP_PORT ?? "5174"}`;
test("app starts empty without sample fixtures and toggles/persists its theme", async ({
  page,
}) => {
  const photoRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/photos/")) photoRequests.push(request.url());
  });
  await page.goto(app);
  await expect(
    page.getByRole("heading", { name: "A home for your images" }),
  ).toBeVisible();
  await expect(page.getByRole("searchbox")).toHaveAttribute(
    "placeholder",
    "Search",
  );
  const toggle = page.getByRole("button", { name: "Switch to light theme" });
  const bell = page.getByRole("button", { name: "Notifications", exact: true });
  const brand = await page.locator(".brand").boundingBox();
  const toggleBounds = await toggle.boundingBox(),
    bellBounds = await bell.boundingBox();
  expect(toggleBounds!.x + toggleBounds!.width).toBeLessThanOrEqual(
    bellBounds!.x,
  );
  expect(Math.abs(toggleBounds!.y - bellBounds!.y)).toBeLessThan(1);
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".pixierge")).toHaveAttribute(
    "data-theme",
    "light",
  );
  await checkAccessibility(page);
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Switch to dark theme" }),
  ).toBeVisible();
  const brandAfter = await page.locator(".brand").boundingBox();
  expect(brandAfter!.x).toBe(brand!.x);
  await page.getByRole("button", { name: "Add your first folder" }).click();
  await expect(
    page.getByRole("button", { name: "Use sample library" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect(photoRequests).toEqual([]);
});
test("local folder, viewer and selection remain intact across theme changes", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(app);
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
  await page
    .getByRole("button", { name: "Open 0-full.jpg", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: /Image viewer/ }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Zoom in" }).click();
  await expect(page.getByText("125%", { exact: true })).toBeVisible();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("dialog")).toHaveAccessibleName(
    `Image viewer: ${nextName}`,
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Select", exact: true }).click();
  await page.getByRole("button", { name: "Select all" }).click();
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(
    page.getByRole("heading", { name: "24 selected" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Deselect 0-full.jpg", exact: true }),
  ).toBeVisible();
  await checkAccessibility(page);
  expect(errors).toEqual([]);
});
test("mobile theme control stays beside notifications at 320px", async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 320, height: 740 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  await page.goto(app);
  const toggle = page.getByRole("button", { name: "Switch to light theme" });
  const bell = page.getByRole("button", { name: "Notifications", exact: true });
  const a = await toggle.boundingBox(),
    b = await bell.boundingBox();
  expect(a!.width).toBeGreaterThanOrEqual(44);
  expect(a!.height).toBeGreaterThanOrEqual(44);
  expect(a!.x + a!.width).toBeLessThanOrEqual(b!.x);
  expect(Math.abs(a!.y - b!.y)).toBeLessThan(1);
  await toggle.tap();
  await expect(page.locator(".pixierge")).toHaveAttribute(
    "data-theme",
    "light",
  );
  await checkAccessibility(page);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await context.close();
});
test("Storybook uses the shared theme toggle without losing selection or folder", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--selection&viewMode=story",
  );
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await expect(page.getByRole("heading", { name: "4 selected" })).toBeVisible();
  await checkAccessibility(page);
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.getByRole("button", { name: "Alpine 24", exact: true }).click();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(
    page.getByRole("heading", { name: "Alpine", exact: true }),
  ).toBeVisible();
  await page.goto("/iframe.html?id=components-search--theme&viewMode=story");
  await expect(
    page.getByRole("button", { name: "Switch to dark theme" }),
  ).toHaveAttribute("aria-pressed", "true");
  await checkAccessibility(page);
});
