import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { MediaFolder } from "../model";
import { FolderTree } from "./folder-tree";

const album1: MediaFolder = {
  id: "album-1",
  name: "Album 1",
  path: "/album-1",
  count: 42,
  childCount: 2,
};

const album2: MediaFolder = {
  id: "album-2",
  name: "Album 2",
  path: "/album-2",
  count: 15,
  childCount: 0,
};

const grandchild: MediaFolder = {
  id: "grandchild",
  parentId: "child",
  name: "Grandchild",
  path: "/album-1/child/grandchild",
  count: 7,
};

const child: MediaFolder = {
  id: "child",
  parentId: "album-1",
  name: "Child",
  path: "/album-1/child",
  count: 12,
  childCount: 1,
};

const folders: MediaFolder[] = [album1, album2, child, grandchild];

it("FolderTree_RendersFolderTree_SelectButtonsAndAriaLabels", () => {
  const onSelect = vi.fn();
  render(
    <FolderTree folders={folders} selected="album-1" onSelect={onSelect} />,
  );

  const nav = screen.getByRole("navigation", { name: "Folders" });
  expect(nav).toBeDefined();

  // Album 1 select button
  const album1Button = screen.getByRole("button", {
    name: /Album 1 42/,
  });
  expect(album1Button).toBeDefined();
  expect(album1Button.getAttribute("aria-current")).toBe("page");

  // Album 2 select button
  const album2Button = screen.getByRole("button", {
    name: /Album 2 15/,
  });
  expect(album2Button).toBeDefined();
  expect(album2Button.getAttribute("aria-current")).toBeNull();

  // Click to select
  fireEvent.click(album2Button);
  expect(onSelect).toHaveBeenCalledWith("album-2");
});

it("FolderTree_FoldersWithChildren_BranchToggleButtonsShown", () => {
  const onSelect = vi.fn();
  const onExpand = vi.fn();
  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={onSelect}
      onExpand={onExpand}
    />,
  );

  // Album 1 has children and is expanded (root folder), should show collapse button
  const collapseButton = screen.getByRole("button", {
    name: /Collapse Album 1/,
  });
  expect(collapseButton).toBeDefined();
  expect(collapseButton.getAttribute("aria-expanded")).toBe("true");

  // Album 2 has no children, should not have expand button
  const album2Expand = screen.queryByRole("button", {
    name: /Expand Album 2/,
  });
  expect(album2Expand).toBeNull();

  // Child folder has children, should show expand button
  const childExpand = screen.getByRole("button", { name: /Expand Child/ });
  expect(childExpand).toBeDefined();
  expect(childExpand.getAttribute("aria-expanded")).toBe("false");

  // Click to expand child folder
  fireEvent.click(childExpand);
  expect(onExpand).toHaveBeenCalledWith("child");

  // Click to collapse album 1 (onExpand not called for collapse)
  fireEvent.click(collapseButton);

  // Should now show expand button
  const expandButton = screen.getByRole("button", {
    name: /Expand Album 1/,
  });
  expect(expandButton.getAttribute("aria-expanded")).toBe("false");
});

it("FolderTree_ExpandCollapseBranches_ChildrenVisibilityUpdates", () => {
  const onSelect = vi.fn();
  const onExpand = vi.fn();
  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={onSelect}
      onExpand={onExpand}
    />,
  );

  // Album 1 is expanded by default (root folder)
  const childButton = screen.getByRole("button", { name: /Child 12/ });
  expect(childButton).toBeDefined();

  // Collapse album 1
  const collapseButton = screen.getByRole("button", {
    name: /Collapse Album 1/,
  });
  fireEvent.click(collapseButton);

  // Child should no longer be visible
  const childButtonAfterCollapse = screen.queryByRole("button", {
    name: /Child 12/,
  });
  expect(childButtonAfterCollapse).toBeNull();

  // Expand album 1 again
  const expandButton = screen.getByRole("button", {
    name: /Expand Album 1/,
  });
  fireEvent.click(expandButton);

  // Child should be visible again
  expect(screen.getByRole("button", { name: /Child 12/ })).toBeDefined();
});

it("FolderTree_SelectingDeepFolder_AncestorsAutoExpanded", () => {
  const onSelect = vi.fn();
  render(
    <FolderTree folders={folders} selected="grandchild" onSelect={onSelect} />,
  );

  // Grandchild should be visible and selected
  const grandchildButton = screen.getByRole("button", {
    name: /Grandchild 7/,
  });
  expect(grandchildButton.getAttribute("aria-current")).toBe("page");

  // Parent (child) should be expanded and visible
  const childButton = screen.getByRole("button", { name: /Child 12/ });
  expect(childButton).toBeDefined();

  // Grandparent (album-1) should be expanded and visible
  const album1Button = screen.getByRole("button", { name: /Album 1 42/ });
  expect(album1Button).toBeDefined();
});

it("FolderTree_MoreFoldersEntryExists_LoadMoreButtonShown", () => {
  const onSelect = vi.fn();
  const onLoadMore = vi.fn();
  const moreFolders = { "album-1": "token-123" };

  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={onSelect}
      onLoadMore={onLoadMore}
      moreFolders={moreFolders}
    />,
  );

  const loadMoreButton = screen.getByRole("button", {
    name: /Load more folders in Album 1/,
  });
  expect(loadMoreButton).toBeDefined();

  fireEvent.click(loadMoreButton);
  expect(onLoadMore).toHaveBeenCalledWith("album-1");
});

it("FolderTree_ControlledExpandedMode_ExpansionChangeReported", () => {
  const onSelect = vi.fn();
  const onExpandedChange = vi.fn();
  const expanded = new Set(["album-1", "child"]);

  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={onSelect}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
    />,
  );

  // Child should be visible (expanded)
  expect(screen.getByRole("button", { name: /Child 12/ })).toBeDefined();

  // Toggle album-1 should call onExpandedChange
  const collapseButton = screen.getByRole("button", {
    name: /Collapse Album 1/,
  });
  fireEvent.click(collapseButton);

  expect(onExpandedChange).toHaveBeenCalled();
  const callArg = onExpandedChange.mock.calls[0][0] as Set<string>;
  expect(callArg.has("album-1")).toBe(false);
  expect(callArg.has("child")).toBe(true);
});

it("FolderTree_BusyMode_AllButtonsDisabled", () => {
  const onSelect = vi.fn();
  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={onSelect}
      busy
    />,
  );

  const selectButton = screen.getByRole("button", {
    name: /Album 2 15/,
  });
  expect((selectButton as HTMLButtonElement).disabled).toBe(true);

  // Album 1 is expanded (root), so button shows Collapse
  const collapseButton = screen.getByRole("button", {
    name: /Collapse Album 1/,
  });
  expect((collapseButton as HTMLButtonElement).disabled).toBe(true);

  // Click should not call onSelect
  fireEvent.click(selectButton);
  expect(onSelect).not.toHaveBeenCalled();
});

it("FolderTree_UncontrolledMode_RootExpandedByDefault", () => {
  render(
    <FolderTree folders={folders} selected="album-1" onSelect={vi.fn()} />,
  );

  const rootCollapse = screen.getByRole("button", {
    name: /Collapse Album 1/,
  });
  expect(rootCollapse.getAttribute("aria-expanded")).toBe("true");
});

it("FolderTree_InitialExpandedIds_SpecifiedBranchExpanded", () => {
  render(
    <FolderTree
      folders={folders}
      selected="album-1"
      onSelect={vi.fn()}
      initialExpandedIds={["child"]}
    />,
  );

  // Child should be expanded, showing grandchild
  expect(screen.getByRole("button", { name: /Grandchild 7/ })).toBeDefined();
});

it("FolderTree_WindowResize_ScrollIntoViewCalledWithoutError", () => {
  const mockScrollIntoView = vi.fn();
  const originalScrollIntoView = Element.prototype.scrollIntoView;
  const originalGetBoundingClientRect =
    HTMLElement.prototype.getBoundingClientRect;

  Element.prototype.scrollIntoView = mockScrollIntoView;
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ height: 10 }) as DOMRect;

  render(
    <FolderTree folders={folders} selected="album-1" onSelect={vi.fn()} />,
  );

  // Dispatch resize event
  window.dispatchEvent(new Event("resize"));

  // Assert scrollIntoView was called
  expect(mockScrollIntoView).toHaveBeenCalled();

  // Restore spies
  Element.prototype.scrollIntoView = originalScrollIntoView;
  HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
});

it("FolderTree_UncontrolledInitialExpandedIds_ChildRowExpanded", () => {
  render(
    <FolderTree
      folders={folders}
      selected="child"
      onSelect={vi.fn()}
      initialExpandedIds={["album-1"]}
    />,
  );

  // Child row should be expanded (no expanded prop, using own state)
  // Find the collapse button (toggles aria-expanded)
  const collapseButton = screen.getByRole("button", {
    name: "Collapse Album 1",
  });
  expect(collapseButton.getAttribute("aria-expanded")).toBe("true");
});
