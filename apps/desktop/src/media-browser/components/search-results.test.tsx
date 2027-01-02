import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { MediaItem } from "../model";
import type { FolderTrailSegment } from "../catalog-bridge";
import { SearchResults } from "./search-results";

const item1: MediaItem = {
  id: "item-1",
  name: "Photo 1.jpg",
  folderId: "album-1",
  thumbnail: "",
  full: "",
  width: 800,
  height: 600,
};

const item2: MediaItem = {
  id: "item-2",
  name: "Photo 2.jpg",
  folderId: "album-2",
  thumbnail: "",
  full: "",
  width: 1024,
  height: 768,
};

const trail1: FolderTrailSegment[] = [
  { id: "album-1", name: "Album 1" },
  { id: "child", name: "Child" },
];

const trail2: FolderTrailSegment[] = [];

const items = [item1, item2];
const trails: Record<string, FolderTrailSegment[]> = {
  "album-1": trail1,
  "album-2": trail2,
};

it("SearchResults_RendersOpenButtonsWithAriaLabels_ListVisibleAndOnOpenCalled", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();

  render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
    />,
  );

  const list = screen.getByRole("list", { name: "Search results" });
  expect(list).toBeDefined();

  // First item should have trail path in aria-label
  const openButton1 = screen.getByRole("button", {
    name: /Open Photo 1\.jpg in Album 1 \/ Child/,
  });
  expect(openButton1).toBeDefined();

  // Second item has no trail, should use simple name
  const openButton2 = screen.getByRole("button", { name: /Open Photo 2\.jpg/ });
  expect(openButton2).toBeDefined();

  // Click to open
  fireEvent.click(openButton1);
  expect(onOpen).toHaveBeenCalledWith(0);
});

it("SearchResults_WithoutPhotosOnly_RendersItemNames", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();

  render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
    />,
  );

  // Should show item names
  expect(screen.getByText("Photo 1.jpg")).toBeDefined();
  expect(screen.getByText("Photo 2.jpg")).toBeDefined();
});

it("SearchResults_WithPhotosOnly_HidesItemNamesButKeepsOpenButtons", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();

  render(
    <SearchResults
      items={items}
      trails={trails}
      photosOnly
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
    />,
  );

  // Should not show item names
  expect(screen.queryByText("Photo 1.jpg")).toBeNull();
  expect(screen.queryByText("Photo 2.jpg")).toBeNull();

  // Open buttons should still be accessible
  expect(
    screen.getByRole("button", {
      name: /Open Photo 1\.jpg in Album 1 \/ Child/,
    }),
  ).toBeDefined();
});

it("SearchResults_ClickingBreadcrumb_CallsOnOpenTrailWithItemAndFolder", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();

  render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
    />,
  );

  // Find breadcrumb button for Album 1 (has class folder-breadcrumb-link)
  const breadcrumbButton = screen.getByTitle("Album 1");
  expect(breadcrumbButton).toBeDefined();

  fireEvent.click(breadcrumbButton);
  // Should call onOpenTrail with item, folderId, and destination flag
  expect(onOpenTrail).toHaveBeenCalledWith(
    item1,
    "album-1",
    expect.any(Boolean),
  );
});

it("SearchResults_ScrolledNearBottom_FiresOnNearEnd", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();
  const onNearEnd = vi.fn();

  const { container } = render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
      onNearEnd={onNearEnd}
    />,
  );

  const ul = container.querySelector("ul") as HTMLUListElement;

  // Mock scroll properties
  Object.defineProperty(ul, "scrollHeight", { value: 1000, writable: true });
  Object.defineProperty(ul, "clientHeight", { value: 500, writable: true });
  Object.defineProperty(ul, "scrollTop", { value: 20, writable: true });

  // Scroll near end (1000 - 20 - 500 = 480, which is <= 480)
  fireEvent.scroll(ul);
  expect(onNearEnd).toHaveBeenCalled();
});

it("SearchResults_ScrolledAwayFromBottom_DoesNotFireOnNearEnd", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();
  const onNearEnd = vi.fn();

  const { container } = render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
      onNearEnd={onNearEnd}
    />,
  );

  const ul = container.querySelector("ul") as HTMLUListElement;

  // Mock scroll properties
  Object.defineProperty(ul, "scrollHeight", { value: 1000, writable: true });
  Object.defineProperty(ul, "clientHeight", { value: 500, writable: true });
  Object.defineProperty(ul, "scrollTop", { value: 0, writable: true });

  // Scroll far from end (1000 - 0 - 500 = 500, which is > 480)
  fireEvent.scroll(ul);
  expect(onNearEnd).not.toHaveBeenCalled();
});

it("SearchResults_ScrolledNearBottomWithStalePaused_DoesNotFireOnNearEnd", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();
  const onNearEnd = vi.fn();

  const { container } = render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId={null}
      onFocusItem={onFocusItem}
      onNearEnd={onNearEnd}
      stalePaused
    />,
  );

  const ul = container.querySelector("ul") as HTMLUListElement;

  // Mock scroll properties
  Object.defineProperty(ul, "scrollHeight", { value: 1000, writable: true });
  Object.defineProperty(ul, "clientHeight", { value: 500, writable: true });
  Object.defineProperty(ul, "scrollTop", { value: 20, writable: true });

  // Scroll near end but stalePaused should prevent callback
  fireEvent.scroll(ul);
  expect(onNearEnd).not.toHaveBeenCalled();
});

it("SearchResults_MatchingFocusItemId_FocusesItemAndCallsOnFocusItem", () => {
  const onOpen = vi.fn();
  const onOpenTrail = vi.fn();
  const onFocusItem = vi.fn();

  render(
    <SearchResults
      items={items}
      trails={trails}
      onOpen={onOpen}
      onOpenTrail={onOpenTrail}
      focusItemId="item-2"
      onFocusItem={onFocusItem}
    />,
  );

  // Should call onFocusItem
  expect(onFocusItem).toHaveBeenCalledWith("item-2");

  // Should focus the button for item-2
  const button = screen.getByRole("button", {
    name: /Open Photo 2\.jpg/,
  });
  expect(document.activeElement).toBe(button);
});
