import { expect, it, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  within,
  waitFor,
  renderHook,
  act,
} from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { useMediaSelection } from "./use-media-selection";
import { createLibrary } from "./fixtures";
import { applySessionAction } from "./session-actions";
it("useMediaSelection_LargeCollectionSelectAllToggleAndInvert_UpdatesCountAndSelectionState", () => {
  const { result } = renderHook(() => useMediaSelection(10000));
  act(() => result.current.begin());
  act(() => result.current.selectAll());
  expect(result.current.count).toBe(10000);
  act(() => result.current.toggle("image-3"));
  expect(result.current.count).toBe(9999);
  act(() => result.current.invert());
  expect(result.current.count).toBe(1);
  expect(result.current.isSelected("image-3")).toBe(true);
});
it("MediaBrowser_SelectionPreviewToggleAndClear_UpdatesCountsAndDisablesActionsAtZero", () => {
  render(<MediaBrowser selectionPreview />);
  expect(screen.getByRole("heading", { name: "4 selected" })).toBeTruthy();
  fireEvent.click(
    screen.getByRole("button", { name: "Deselect Alpine morning 01.jpg" }),
  );
  expect(screen.getByRole("heading", { name: "3 selected" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  fireEvent.click(screen.getByText("More"));
  fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  expect(
    (screen.getByRole("button", { name: "Move" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});
it("MediaBrowser_SelectAllTenThousandItems_SelectionRemainsWindowed", () => {
  const { container } = render(<MediaBrowser selectionPreview count={10000} />);
  fireEvent.click(screen.getByRole("button", { name: "Select all" }));
  expect(screen.getByRole("heading", { name: "10,000 selected" })).toBeTruthy();
  expect(container.querySelectorAll(".image-tile").length).toBeLessThan(60);
  fireEvent.click(
    screen.getByRole("button", { name: "Deselect Alpine morning 01.jpg" }),
  );
  expect(screen.getByRole("heading", { name: "9,999 selected" })).toBeTruthy();
});
it("MediaBrowser_DeleteWithConfirmationAndUndo_RestoresCollectionCount", async () => {
  render(<MediaBrowser selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  const dialog = screen.getByRole("dialog", { name: "Delete 4 images" });
  expect(screen.getByRole("heading", { name: "4 selected" })).toBeTruthy();
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Delete from session" }),
  );
  await screen.findByRole("button", { name: "Undo" });
  expect(screen.getAllByText("68 images").length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.getAllByText("72 images").length).toBeGreaterThan(0);
});
it("MediaBrowser_CopySelectionToDestination_RetainsOriginalsAndUpdatesSession", async () => {
  render(<MediaBrowser selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  const dialog = screen.getByRole("dialog", { name: "Copy 4 images" });
  fireEvent.change(within(dialog).getByLabelText("Destination folder"), {
    target: { value: "coast" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Copy here" }));
  await screen.findByRole("button", { name: "Undo" });
  expect(screen.getAllByText("76 images").length).toBeGreaterThan(0);
});
it("MediaBrowser_ActionFailsThenRetry_PreservesSelectionAndSucceeds", async () => {
  render(<MediaBrowser selectionPreview failFirstAction />);
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  const dialog = screen.getByRole("dialog", { name: "Move 4 images" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Move here" }));
  await screen.findByRole("alert");
  expect(screen.getByRole("heading", { name: "4 selected" })).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Try again" }));
  await screen.findByRole("button", { name: "Undo" });
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("MediaBrowser_CancelBulkAction_LeavesCollectionAndSelectionUnchanged", () => {
  render(<MediaBrowser selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }),
  );
  expect(screen.getByRole("heading", { name: "4 selected" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("applySessionAction_MoveAndValidateDestination_SourceUnchangedAndMissingDestinationThrows", () => {
  const source = createLibrary(6);
  const ids = new Set(["image-0"]);
  const next = applySessionAction(source, ids, "move", "coast", 1);
  expect(next.items[0].folderId).toBe("coast");
  expect(source.items[0].folderId).toBe("alpine");
  expect(next.folders.find((f) => f.id === "coast")?.count).toBe(3);
  expect(() => applySessionAction(source, ids, "copy", "missing", 1)).toThrow(
    "destination",
  );
});
it("MediaBrowser_TouchLongPressEntersSelection_NextTapTogglesSelection", () => {
  vi.useFakeTimers();
  try {
    render(<MediaBrowser />);
    const tile = screen.getByRole("button", {
      name: "Open Alpine morning 01.jpg",
    });
    function touch(type: string) {
      const e = new Event(type, { bubbles: true });
      Object.defineProperties(e, {
        pointerType: { value: "touch" },
        button: { value: 0 },
        clientX: { value: 20 },
        clientY: { value: 20 },
      });
      fireEvent(tile, e);
    }
    touch("pointerdown");
    act(() => vi.advanceTimersByTime(500));
    touch("pointerup");
    fireEvent.click(tile);
    expect(screen.getByRole("heading", { name: "1 selected" })).toBeTruthy();
    touch("pointerdown");
    touch("pointerup");
    fireEvent.click(tile);
    expect(screen.getByRole("heading", { name: "0 selected" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});
