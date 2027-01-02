import { expect, it } from "vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { createLibrary } from "./fixtures";
import type { LibraryAdapter } from "./model";
async function deleteOne(adapter?: LibraryAdapter) {
  const view = render(
    <MediaBrowser count={1} selectionPreview adapter={adapter} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Delete from session",
    }),
  );
  await screen.findByRole("button", { name: "Undo" });
  return view;
}
it("MediaBrowser_UndoAfterFailedFolderRead_RestoresBrowsing", async () => {
  const view = await deleteOne();
  fireEvent.change(view.container.querySelector('input[type="file"]')!, {
    target: {
      files: [new File(["text"], "notes.txt", { type: "text/plain" })],
    },
  });
  await screen.findByRole("heading", { name: "We couldn’t open this folder" });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(
    screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("heading", { name: "We couldn’t open this folder" }),
  ).toBeNull();
});
it("MediaBrowser_PendingReplacementFolder_CancelsAndIgnoresLateResult", async () => {
  let finish!: (library: ReturnType<typeof createLibrary>) => void;
  await deleteOne({
    chooseFolder: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
  fireEvent.click(screen.getByRole("button", { name: "Use sample library" }));
  await screen.findByRole("heading", { name: "Reading folder" });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  finish(createLibrary(12));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
    ).toBeTruthy(),
  );
  expect(screen.getAllByText("1 image").length).toBeGreaterThan(0);
  expect(screen.queryByText("12 images")).toBeNull();
});
it("MediaBrowser_SelectionPreviewWithInitialSearch_SeedsOnlyMatchingImages", () => {
  render(<MediaBrowser initialSearch="Still water" selectionPreview />);
  expect(screen.getByRole("heading", { name: "1 selected" })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Deselect Still water 01.jpg" }),
  ).toBeTruthy();
});
