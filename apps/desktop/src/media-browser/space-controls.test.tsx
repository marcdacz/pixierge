import { expect, it } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { gridWindow } from "./model";

it("collapses and restores folders without losing the current folder", () => {
  const { container } = render(<MediaBrowser />);
  const sidebar = container.querySelector(".sidebar") as HTMLElement;
  fireEvent.click(within(sidebar).getByRole("button", { name: /Alpine\s*24/ }));
  fireEvent.click(screen.getByRole("button", { name: "Collapse folders" }));
  expect((container.querySelector(".sidebar") as HTMLElement).hidden).toBe(
    true,
  );
  expect(screen.getByRole("heading", { name: "Alpine" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Expand folders" }));
  expect((container.querySelector(".sidebar") as HTMLElement).hidden).toBe(
    false,
  );
  expect(
    within(container.querySelector(".sidebar") as HTMLElement)
      .getByRole("button", { name: /Alpine\s*24/ })
      .getAttribute("aria-current"),
  ).toBe("page");
});
it("hides only visible captions while preserving accessible filenames and selection", () => {
  const { container } = render(<MediaBrowser selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Hide filenames" }));
  expect(container.querySelectorAll(".image-name").length).toBe(0);
  fireEvent.click(
    screen.getByRole("button", { name: "Deselect Alpine morning 01.jpg" }),
  );
  expect(screen.getByRole("heading", { name: "3 selected" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Show filenames" }));
  expect(container.querySelectorAll(".image-name").length).toBeGreaterThan(0);
  expect(screen.getByRole("heading", { name: "3 selected" })).toBeTruthy();
});
it("opens and navigates images without captions", async () => {
  render(<MediaBrowser initialPhotosOnly />);
  fireEvent.click(
    screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
  );
  await screen.findByRole("dialog", { name: /Alpine morning/ });
  fireEvent.keyDown(screen.getByRole("button", { name: "Back to folder" }), {
    key: "ArrowRight",
  });
  expect(screen.getByRole("dialog", { name: /Still water/ })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: "Back to folder" }), {
    key: "Escape",
  });
  await waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Open Still water 01.jpg",
    ),
  );
});
it("keeps photo-only geometry square, caption-free and windowed", () => {
  const full = gridWindow(10000, 1000, 700, 0, 192, false, true);
  expect(full.rowHeight).toBe(Math.round(full.tileWidth) + 4);
  expect(full.end - full.start).toBeLessThan(60);
  const { container } = render(
    <MediaBrowser count={10000} initialPhotosOnly initialSidebarCollapsed />,
  );
  expect(container.querySelectorAll(".image-tile").length).toBeLessThan(60);
  expect(
    screen
      .getAllByRole("button", { name: "Show filenames" })
      .every((button) => button.getAttribute("aria-pressed") === "true"),
  ).toBe(true);
});
