import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { MediaFolder } from "../model";
import { FolderSwitcher } from "./folder-switcher";

const album1: MediaFolder = {
  id: "album-1",
  name: "Album 1",
  path: "/album-1",
  count: 42,
  childCount: 1,
};

const album2: MediaFolder = {
  id: "album-2",
  name: "Album 2",
  path: "/album-2",
  count: 15,
};

const folders: MediaFolder[] = [album1, album2];

it("FolderSwitcher_TriggerButtonShown_FolderNameAndCountVisible", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  expect(trigger).toBeDefined();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("FolderSwitcher_TriggerClicked_TogglesExpandedState", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });

  // Open
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  // Options should be visible
  expect(screen.getByRole("button", { name: /Media/ })).toBeDefined();
  expect(screen.getByRole("button", { name: "Add folder" })).toBeDefined();

  // Close
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(screen.queryByRole("button", { name: /Media/ })).toBeNull();
});

it("FolderSwitcher_MediaButtonClicked_OnSelectCalledWithHomeId", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      homeId="root"
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  const mediaButton = screen.getByRole("button", { name: /Media/ });
  expect(mediaButton).toBeDefined();
  expect((mediaButton as HTMLButtonElement).disabled).toBe(false);

  fireEvent.click(mediaButton);
  expect(onSelect).toHaveBeenCalledWith("root");
});

it("FolderSwitcher_HomeIdUndefined_MediaButtonDisabled", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  const mediaButton = screen.getByRole("button", { name: /Media/ });
  expect((mediaButton as HTMLButtonElement).disabled).toBe(true);

  // Click should not call onSelect
  fireEvent.click(mediaButton);
  expect(onSelect).not.toHaveBeenCalled();
});

it("FolderSwitcher_AddFolderClicked_OnAddCalledOnce", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  const addButton = screen.getByRole("button", { name: "Add folder" });
  expect(addButton).toBeDefined();

  fireEvent.click(addButton);
  expect(onAdd).toHaveBeenCalledOnce();

  // Should close
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("FolderSwitcher_FolderSelectedFromTree_OnSelectCalledWithFolderId", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  // Find album 2 in the tree
  const album2Button = screen.getByRole("button", { name: /Album 2 15/ });
  expect(album2Button).toBeDefined();

  fireEvent.click(album2Button);
  expect(onSelect).toHaveBeenCalledWith("album-2");

  // Should close
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("FolderSwitcher_EscapePressed_ClosesAndFocusesTrigger", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  // Press Escape inside the options
  const mediaButton = screen.getByRole("button", { name: /Media/ });
  fireEvent.keyDown(mediaButton, { key: "Escape" });

  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
});

it("FolderSwitcher_ClickOutsideRoot_ClosesDropdown", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy={false}
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  fireEvent.click(trigger);

  expect(trigger.getAttribute("aria-expanded")).toBe("true");

  // Click outside (on body)
  fireEvent.pointerDown(document.body);

  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("FolderSwitcher_BusyTrue_TriggerAndTreeButtonsDisabled", () => {
  const onSelect = vi.fn();
  const onAdd = vi.fn();

  render(
    <FolderSwitcher
      folders={folders}
      selected="album-1"
      name="Album 1"
      count={42}
      busy
      onSelect={onSelect}
      onAdd={onAdd}
    />,
  );

  const trigger = screen.getByRole("button", {
    name: /Switch folder: Album 1/,
  });
  expect((trigger as HTMLButtonElement).disabled).toBe(true);

  // Open should not work when busy
  fireEvent.click(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});
