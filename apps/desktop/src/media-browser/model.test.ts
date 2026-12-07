import { expect, it } from "vitest";
import { gridWindow } from "./model";
import { createLibrary } from "./fixtures";
it("keeps a 10,000-item library bounded to visible rows and overscan at either end", () => {
  for (const top of [0, 10000, 200000]) {
    const g = gridWindow(10000, 1000, 700, top, 192);
    expect(g.end - g.start).toBeLessThanOrEqual(50);
    expect(g.start).toBeGreaterThanOrEqual(0);
    expect(g.end).toBeLessThanOrEqual(10000);
    expect(g.offset % g.rowHeight).toBe(0);
  }
});
it("handles narrow layouts and an empty collection", () => {
  expect(gridWindow(1, 100, 400, 0, 192).columns).toBe(1);
  expect(gridWindow(0, 100, 400, 0, 192).end).toBe(0);
});
it("does not request original-size images for grid thumbnails", () => {
  const data = createLibrary(10000);
  expect(new Set(data.items.map((i) => i.id)).size).toBe(10000);
  expect(
    data.items.every(
      (i) => i.thumbnail.endsWith("-thumb.jpg") && i.full.endsWith("-full.jpg"),
    ),
  ).toBe(true);
});
