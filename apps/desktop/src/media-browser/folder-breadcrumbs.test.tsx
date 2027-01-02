import { expect, it, vi } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { MediaFolder } from "./model";
import {
  FolderBreadcrumbs,
  folderTrail,
} from "./components/folder-breadcrumbs";

const folder = (
  id: string,
  name: string,
  parentId?: string,
  path = name,
): MediaFolder => ({
  id,
  parentId,
  name,
  path,
  count: 0,
});

it("folderTrail_BuildsTrailById_IncludesRepeatedNames", () => {
  const root = folder("root", "Same");
  const branch = folder("branch", "Same", "root");
  const current = folder("current", "Current", "branch");
  expect(folderTrail([root, branch, current], current)).toEqual([
    root,
    branch,
    current,
  ]);
  expect(folderTrail([root, current], current)).toEqual([current]);
  expect(folderTrail([root, branch, current], undefined)).toEqual([]);
});

it("FolderBreadcrumbs_FollowsAncestors_ExposesHiddenFoldersByKeyboard", () => {
  const folders = [
    folder("root", "Field notes"),
    folder("a", "Alpine", "root"),
    folder("b", "2026", "a"),
    folder("c", "December", "b"),
    folder("d", "Camp", "c"),
    folder("e", "North ridge", "d"),
  ];
  const onSelect = vi.fn();
  render(
    <FolderBreadcrumbs
      folder={folders[5]}
      folders={folders}
      onSelect={onSelect}
    />,
  );
  expect(screen.getByRole("navigation", { name: "Folder path" })).toBeTruthy();
  expect(screen.getByText("North ridge").getAttribute("aria-current")).toBe(
    "page",
  );
  expect(screen.getByText("Field notes")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Alpine" })).toBeNull();

  const more = screen.getByRole("button", {
    name: "Show 3 hidden folders",
  });
  fireEvent.click(more);
  const dialog = screen.getByRole("dialog", { name: "Hidden folders" });
  expect(within(dialog).getByRole("button", { name: "Alpine" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("navigation", { name: "Folder path" }), {
    key: "Escape",
  });
  expect(document.activeElement).toBe(more);
  expect(screen.queryByRole("dialog", { name: "Hidden folders" })).toBeNull();
});

it("FolderBreadcrumbs_SelectsLoadedAncestor_ToleratesIncompleteChain", () => {
  const path = "Field notes / Missing / Current";
  const root = folder("root", "Field notes");
  const branch = folder("branch", "Branch", "unloaded");
  const current = folder("current", "Current", "branch", path);
  const onSelect = vi.fn();
  render(
    <FolderBreadcrumbs
      folder={current}
      folders={[root, branch]}
      onSelect={onSelect}
    />,
  );
  expect(screen.getByText(path)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Field notes" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Branch" }));
  expect(onSelect).toHaveBeenCalledWith("branch");
});

it("FolderBreadcrumbs_ActivatesHiddenAncestor_ReturnsFocusToNav", async () => {
  const folders = [
    folder("root", "Field notes"),
    folder("a", "Alpine", "root"),
    folder("b", "2026", "a"),
    folder("c", "December", "b"),
    folder("d", "Camp", "c"),
    folder("e", "North ridge", "d"),
  ];
  const onSelect = vi.fn();
  render(
    <FolderBreadcrumbs
      folder={folders[5]}
      folders={folders}
      onSelect={onSelect}
    />,
  );
  const nav = screen.getByRole("navigation", { name: "Folder path" });
  const more = screen.getByRole("button", { name: "Show 3 hidden folders" });
  fireEvent.click(more);
  const hidden = within(
    screen.getByRole("dialog", { name: "Hidden folders" }),
  ).getByRole("button", { name: "Alpine" });
  hidden.focus();
  fireEvent.click(hidden);
  expect(onSelect).toHaveBeenCalledWith("a");
  await waitFor(() => expect(document.activeElement).toBe(nav));
});

it("FolderBreadcrumbs_OutsidePointerdown_ClosesOverflowPopover", () => {
  // Use a long folder trail to force overflow
  const folders = [
    folder("root", "Field notes"),
    folder("a", "Very long collection name alpha", "root"),
    folder("b", "Very long collection name beta", "a"),
    folder("c", "Very long collection name gamma", "b"),
    folder("d", "Very long collection name delta", "c"),
    folder("e", "Very long collection name epsilon", "d"),
    folder("f", "Very long collection name zeta", "e"),
    folder("g", "Very long collection name eta", "f"),
    folder("h", "Very long collection name theta", "g"),
    folder("i", "Very long collection name iota", "h"),
    folder("j", "Very long collection name kappa", "i"),
    folder("k", "Very long collection name lambda", "j"),
    folder("l", "Very long collection name mu", "k"),
    folder("m", "Very long collection name nu", "l"),
    folder("n", "Very long collection name xi", "m"),
  ];
  render(
    <FolderBreadcrumbs
      folder={folders[14]}
      folders={folders}
      onSelect={vi.fn()}
    />,
  );

  // Find the overflow button
  const buttons = screen.getAllByRole("button");
  const moreButton = buttons.find((btn) =>
    btn.getAttribute("aria-label")?.startsWith("Show"),
  );

  // Assert overflow button exists
  expect(moreButton).toBeTruthy();
  if (!moreButton) return;

  fireEvent.click(moreButton);

  // Assert popover opened
  const dialog = screen.getByRole("dialog", { name: "Hidden folders" });
  expect(dialog).toBeTruthy();

  // Close popover with outside pointerdown
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("dialog", { name: "Hidden folders" })).toBeNull();
});
