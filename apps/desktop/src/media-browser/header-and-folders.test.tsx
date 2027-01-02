import { expect, it } from "vitest";
import {
  render,
  screen,
  fireEvent,
  within,
  waitFor,
} from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { descendantFolderIds } from "./model";
import { createLibrary } from "./fixtures";
import { applySessionAction } from "./session-actions";
it("MediaBrowser_FilenameFilter_FiltersCurrentFolderAndRecoversFromNoResults", async () => {
  render(<MediaBrowser />);
  const input = screen.getByRole("searchbox", { name: "Search this folder" });
  fireEvent.change(input, { target: { value: "Alpine" } });
  await screen.findAllByText("6 images");
  expect(
    screen.queryByRole("button", { name: "Open Still water 01.jpg" }),
  ).toBeNull();
  fireEvent.change(input, { target: { value: "no-match-here" } });
  await screen.findByRole("heading", { name: "No matching images" });
  fireEvent.click(
    within(
      screen.getByRole("search", { name: "Current folder search" }),
    ).getByRole("button", { name: "Clear search" }),
  );
  await screen.findAllByText("72 images");
});
it("MediaBrowser_LoadedBreadcrumbsAndFolderCards_ShowsPathAndCardStyleChildFolders", () => {
  render(<MediaBrowser />);
  const path = screen.getByRole("navigation", { name: "Folder path" });
  expect(
    within(path).getByText("Field notes").getAttribute("aria-current"),
  ).toBe("page");
  const alpine = screen.getByRole("button", { name: /^Alpine 24 images$/ });
  expect(alpine.className).toContain("folder-tile");
  expect(within(alpine).getByText("Alpine")).toBeTruthy();
  expect(within(alpine).getByText("24 images")).toBeTruthy();

  fireEvent.click(alpine);
  expect(screen.getByRole("heading", { name: "Alpine" })).toBeTruthy();
  expect(
    within(screen.getByRole("navigation", { name: "Folder path" })).getByRole(
      "button",
      { name: "Field notes" },
    ),
  ).toBeTruthy();
});

it("MediaBrowser_ManyChildFolders_CapsCardsAndShowsOverflowCopy", () => {
  render(<MediaBrowser manyChildFolders />);
  const strip = screen.getByRole("group", {
    name: "Subfolders in Field notes",
  });
  expect(strip.querySelectorAll(".folder-tile")).toHaveLength(12);
  expect(
    within(strip).getByText(/Showing the first 12 subfolders/),
  ).toBeTruthy();
});

it("MediaBrowser_NotificationsPanel_OpensAndClosesWithoutChangingSelection", () => {
  render(<MediaBrowser selectionPreview />);
  const bell = screen.getByRole("button", { name: "Notifications" });
  fireEvent.click(bell);
  expect(screen.getByRole("dialog", { name: "Notifications" })).toBeTruthy();
  expect(screen.getByText("No notifications yet")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("heading", { name: "Notifications" }), {
    key: "Escape",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByRole("heading", { name: "4 selected" })).toBeTruthy();
  expect(document.activeElement).toBe(bell);
  expect((screen.getByRole("searchbox") as HTMLInputElement).disabled).toBe(
    true,
  );
});
it("MediaBrowser_NestedFolderBrowsing_NavigatesAndCollapsesAncestorBranch", () => {
  render(<MediaBrowser />);
  fireEvent.click(screen.getByRole("button", { name: "Camp 6" }));
  expect(screen.getByRole("heading", { name: "Camp" })).toBeTruthy();
  expect(screen.getAllByText("6 images").length).toBeGreaterThan(0);
  expect(
    screen.getByRole("button", { name: "Open Woodland 01.jpg" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Collapse Alpine" }));
  expect(screen.queryByRole("button", { name: "Camp 6" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Expand Alpine" }));
  expect(
    screen.getByRole("button", { name: "Camp 6" }).getAttribute("aria-current"),
  ).toBe("page");
});
it("applySessionAction_NestedFolderMove_CountsDescendantMediaConsistently", () => {
  const data = createLibrary();
  expect(descendantFolderIds(data.folders, "alpine").has("alpine-camp")).toBe(
    true,
  );
  let level = 1,
    folder = data.folders.find((f) => f.id === "alpine-camp")!;
  while (folder.parentId) {
    level++;
    folder = data.folders.find((f) => f.id === folder.parentId)!;
  }
  expect(level).toBe(5);
  const next = applySessionAction(
    data,
    new Set(["image-6"]),
    "move",
    "coast",
    1,
  );
  expect(next.folders.find((f) => f.id === "alpine-camp")?.count).toBe(5);
  expect(next.folders.find((f) => f.id === "alpine-year")?.count).toBe(5);
  expect(next.folders.find((f) => f.id === "alpine")?.count).toBe(23);
  expect(next.folders.find((f) => f.id === "coast")?.count).toBe(25);
  expect(next.items.length).toBe(72);
});
it("createLibrary_EightLevelLibrary_ProvidesMediaInDeepestFolder", () => {
  const data = createLibrary(72, 8);
  let depth = 1,
    folder = data.folders.find((f) => f.id === "alpine-originals")!;
  while (folder.parentId) {
    depth++;
    folder = data.folders.find((f) => f.id === folder.parentId)!;
  }
  expect(depth).toBe(8);
  expect(
    data.items.filter((i) => i.folderId === "alpine-originals").length,
  ).toBe(6);
  render(<MediaBrowser folderDepth={8} />);
  fireEvent.click(screen.getByRole("button", { name: "Originals 6" }));
  expect(screen.getByRole("heading", { name: "Originals" })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Open Woodland 01.jpg" }),
  ).toBeTruthy();
});
