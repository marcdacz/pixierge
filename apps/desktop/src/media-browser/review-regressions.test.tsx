import { expect, it, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  within,
  waitFor,
} from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { FolderTree } from "./components/folder-tree";
import { ThumbnailCache } from "./thumbnail-cache";
async function copyOne() {
  render(<MediaBrowser count={1} selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Copy" }));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Copy here",
    }),
  );
  await screen.findByRole("button", { name: "Undo" });
}
it("MediaBrowser_UndoRemovesSelectedCopy_ClearsSelection", async () => {
  await copyOne();
  fireEvent.click(screen.getByRole("button", { name: "Select images" }));
  fireEvent.click(
    screen.getByRole("button", { name: "Select Alpine morning 01 copy.jpg" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.queryByRole("heading", { name: /selected/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Move" })).toBeNull();
  expect(
    document.querySelector(".browser-toolbar .title-row > span")?.textContent,
  ).toContain("1 image");
});
it("MediaBrowser_UndoRemovesActiveViewer_ClosesViewerSafely", async () => {
  await copyOne();
  fireEvent.click(
    screen.getByRole("button", { name: "Open Alpine morning 01 copy.jpg" }),
  );
  await screen.findByRole("dialog", { name: /Image viewer/ });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
  ).toBeTruthy();
});
it("MediaBrowser_ConfirmPendingMoveDestination_DestinationLockedAndMoveCompleted", async () => {
  render(<MediaBrowser count={1} selectionPreview />);
  fireEvent.click(screen.getByRole("button", { name: "Move" }));
  const dialog = within(screen.getByRole("dialog"));
  const target = dialog.getByLabelText(
    "Destination folder",
  ) as HTMLSelectElement;
  fireEvent.change(target, { target: { value: "coast" } });
  fireEvent.click(dialog.getByRole("button", { name: "Move here" }));
  expect(target.disabled).toBe(true);
  expect(target.value).toBe("coast");
  await screen.findByText("1 image moved to Coast.");
});
it("MediaBrowser_ThumbnailSourceReplaced_FailedTileRecovers", () => {
  const view = render(<MediaBrowser brokenImage />);
  fireEvent.error(view.container.querySelector(".thumbnail img")!);
  expect(screen.getByText("Preview unavailable")).toBeTruthy();
  view.rerender(<MediaBrowser brokenImage={false} />);
  expect(screen.queryByText("Preview unavailable")).toBeNull();
  expect(
    view.container
      .querySelector<HTMLImageElement>('.image-tile[data-index="0"] img')
      ?.getAttribute("src"),
  ).toBe("/photos/0-thumb.jpg");
});
it("MediaBrowser_CountAndDepthControlsChanged_FixtureDataResets", () => {
  const view = render(<MediaBrowser count={72} folderDepth={5} />);
  view.rerender(<MediaBrowser count={10000} folderDepth={8} />);
  expect(screen.getByText("10,000 images")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Originals / })).toBeTruthy();
  expect(screen.queryByText("72 images")).toBeNull();
});
it("FolderTree_LargeFolderCollection_UnrelatedBranchesStayCollapsed", () => {
  const folders = [
    { id: "root", name: "Media", path: "Media", count: 0 },
    ...Array.from({ length: 100 }, (_, i) => ({
      id: `branch-${i}`,
      parentId: "root",
      name: `Collection ${i}`,
      path: "Media",
      count: 0,
    })),
    ...Array.from({ length: 9900 }, (_, i) => ({
      id: `leaf-${i}`,
      parentId: `branch-${i % 100}`,
      name: `Folder ${i}`,
      path: "Media",
      count: 0,
    })),
  ];
  const view = render(
    <FolderTree folders={folders} selected="root" onSelect={() => {}} />,
  );
  expect(view.container.querySelectorAll(".folder-tree-row").length).toBe(101);
  fireEvent.click(screen.getByRole("button", { name: "Expand Collection 0" }));
  expect(view.container.querySelectorAll(".folder-tree-row").length).toBe(200);
});
it("ThumbnailCache_BoundedDecodeAndEviction_QueuedWorkCancelledAndEvictedUrlsRevoked", async () => {
  const pending: Array<(url: string) => void> = [];
  const renderImage = vi.fn(
    () => new Promise<string>((resolve) => pending.push(resolve)),
  );
  const revoke = vi.fn();
  const cache = new ThumbnailCache(renderImage, revoke, 1, 2);
  const a = cache.acquire(new File([], "a.jpg"));
  const b = cache.acquire(new File([], "b.jpg"));
  const c = cache.acquire(new File([], "c.jpg"));
  const cancelled = expect(c.promise).rejects.toMatchObject({
    name: "AbortError",
  });
  c.release();
  await cancelled;
  expect(renderImage).toHaveBeenCalledTimes(2);
  pending[0]("blob:a");
  pending[1]("blob:b");
  await Promise.all([a.promise, b.promise]);
  a.release();
  expect(revoke).toHaveBeenCalledWith("blob:a");
  b.release();
  cache.dispose();
  expect(revoke).toHaveBeenCalledWith("blob:b");
  expect(renderImage).toHaveBeenCalledTimes(2);
});
it("ThumbnailCache_DisposeBeforeThumbnailFinishes_LateThumbnailReleased", async () => {
  let finish!: (url: string) => void;
  const revoke = vi.fn();
  const cache = new ThumbnailCache(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    revoke,
  );
  const lease = cache.acquire(new File([], "a.jpg"));
  const cancelled = expect(lease.promise).rejects.toMatchObject({
    name: "AbortError",
  });
  await Promise.resolve();
  cache.dispose();
  finish("blob:late");
  await cancelled;
  expect(revoke).toHaveBeenCalledWith("blob:late");
});
