import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MediaBrowser } from "./browser-preview";
import { createLibrary, deniedAdapter } from "./fixtures";
it("MediaBrowser_MountTenThousandItems_VirtualizesTilesAndDefersViewerImages", () => {
  const { container } = render(<MediaBrowser count={10000} />);
  expect(container.querySelectorAll(".image-tile").length).toBeLessThan(60);
  expect(container.querySelector(".full-image")).toBeNull();
  expect(screen.getByText("10,000 images")).toBeTruthy();
});
it("MediaBrowser_OpenNavigateZoomAndClose_RestoresFocusToCurrentImage", async () => {
  render(<MediaBrowser />);
  fireEvent.click(
    screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
  );
  expect(
    await screen.findByRole("dialog", { name: /Alpine morning/ }),
  ).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: "Back to folder" }), {
    key: "ArrowRight",
  });
  expect(screen.getByRole("dialog", { name: /Still water/ })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(screen.getByText("125%")).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("button", { name: "Back to folder" }), {
    key: "Escape",
  });
  await waitFor(() =>
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Open Still water 01.jpg",
    ),
  );
});
it("MediaBrowser_SingleImageLibrary_DisablesNextAndPreviousButtons", async () => {
  render(<MediaBrowser count={1} />);
  fireEvent.click(screen.getByRole("button", { name: /Open Alpine/ }));
  await screen.findByRole("dialog");
  expect(
    (screen.getByRole("button", { name: "Next image" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (
      screen.getByRole("button", {
        name: "Previous image",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
});
it("MediaBrowser_UseSampleLibraryFromEmptyState_AddsFolderAndShowsStatus", async () => {
  render(
    <MediaBrowser
      initialState="empty"
      adapter={{ chooseFolder: async () => createLibrary(12) }}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Add your first folder" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Use sample library" }));
  await screen.findByText("12 images");
  expect(screen.getByRole("status").textContent).toContain("Folder added");
});
it("MediaBrowser_UseSampleLibraryWithDeniedAdapter_ShowsRecoverableErrorAndRetry", async () => {
  render(<MediaBrowser initialState="empty" adapter={deniedAdapter} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Add your first folder" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Use sample library" }));
  await screen.findByText("We couldn’t open this folder");
  expect(screen.getByText(/Check its permissions/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Choose another folder" }),
  ).toBeTruthy();
});
it("MediaBrowser_CancelPendingFolderRead_IgnoresLateResult", async () => {
  let resolve!: (v: ReturnType<typeof createLibrary>) => void;
  render(
    <MediaBrowser
      initialState="empty"
      adapter={{
        chooseFolder: () =>
          new Promise((r) => {
            resolve = r;
          }),
      }}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Add your first folder" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Use sample library" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  resolve(createLibrary());
  await waitFor(() =>
    expect(screen.getByText("A home for your images")).toBeTruthy(),
  );
});

it("MediaBrowser_ThumbnailLoadError_ShowsFallbackAndKeepsOpenControl", () => {
  const { container } = render(<MediaBrowser brokenImage />);
  fireEvent.error(container.querySelector(".thumbnail img")!);
  expect(screen.getByText("Preview unavailable")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Open Alpine morning 01.jpg" }),
  ).toBeTruthy();
});
it("MediaBrowser_SelectLocalFiles_CreatesObjectUrlsAndRevokesOnUnmount", async () => {
  const create = vi.fn(() => "blob:fixture"),
    revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = create;
      static revokeObjectURL = revoke;
    },
  );
  try {
    const { container, unmount } = render(
      <MediaBrowser initialState="empty" />,
    );
    const file = new File(["fixture"], "local.jpg", { type: "image/jpeg" });
    Object.defineProperty(file, "webkitRelativePath", {
      value: "My photos/local.jpg",
    });
    fireEvent.change(container.querySelector('input[type="file"]')!, {
      target: { files: [file] },
    });
    await screen.findByText("1 image");
    expect(screen.getByRole("button", { name: "Open local.jpg" })).toBeTruthy();
    expect(create).toHaveBeenCalledOnce();
    unmount();
    expect(revoke).toHaveBeenCalledWith("blob:fixture");
  } finally {
    vi.unstubAllGlobals();
  }
});
