import { test, expect } from "@playwright/test";
test("viewer Undo is inside the modal and keyboard reachable", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--single-image&args=selectionPreview:true&viewMode=story",
  );
  await page.getByRole("button", { name: "Copy", exact: true }).click();
  await page.getByRole("button", { name: "Copy here" }).click();
  await page
    .getByRole("button", {
      name: "Open Alpine morning 01 copy.jpg",
      exact: true,
    })
    .click();
  const viewer = page.getByRole("dialog", { name: /Image viewer/ });
  await expect(viewer).toBeVisible();
  await page.getByRole("button", { name: "Reset zoom and pan" }).focus();
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Undo", exact: true }),
  ).toBeFocused();
  await expect(
    viewer.getByRole("button", { name: "Undo", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(viewer).toHaveCount(0);
  await expect(
    page.locator(".browser-toolbar .title-row > span"),
  ).toContainText("1 image");
});
test("More actions restore keyboard focus to their trigger", async ({
  page,
}) => {
  await page.goto(
    "/iframe.html?id=milestone-1-media-browser--selection&viewMode=story",
  );
  const more = page.locator('summary[aria-label="More selection actions"]');
  await more.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Invert selection" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "68 selected" }),
  ).toBeVisible();
  await expect(more).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  await expect(
    page.getByRole("heading", { name: "68 selected" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Invert selection" }),
  ).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("heading", { name: "68 selected" })).toHaveCount(
    0,
  );
});
