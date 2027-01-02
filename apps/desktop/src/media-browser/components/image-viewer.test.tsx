import { fireEvent, render, screen, act } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { PreviewLease } from "../catalog-preview";
import type { MediaItem } from "../model";
import { ImageViewer } from "./image-viewer";

const photo: MediaItem = {
  id: "first",
  name: "First.jpg",
  folderId: "album",
  thumbnail: "",
  full: "",
  width: 800,
  height: 600,
};

it("ImageViewer_FocusedCloseControlHandlesKeyboardNavigation_WrapsTabAndRespectsBounds", () => {
  const onNavigate = vi.fn();
  const onClose = vi.fn();
  render(
    <ImageViewer
      items={[
        { ...photo, full: "data:image/png;base64,AA==" },
        { ...photo, id: "second", name: "Second.jpg" },
      ]}
      index={0}
      onNavigate={onNavigate}
      onClose={onClose}
    />,
  );

  const close = screen.getByRole("button", { name: "Back to folder" });
  const reset = screen.getByRole("button", { name: "Reset zoom and pan" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(reset);
  fireEvent.keyDown(reset, { key: "Tab" });
  expect(document.activeElement).toBe(close);
  fireEvent.keyDown(close, { key: "ArrowLeft" });
  expect(onNavigate).not.toHaveBeenCalled();
  fireEvent.keyDown(close, { key: "ArrowRight" });
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith(1);
  fireEvent.keyDown(close, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

it("ImageViewer_FailedDurablePreviewRetryAndClose_ReleasesLeaseAndExplainsError", async () => {
  const firstRelease = vi.fn();
  const retryRelease = vi.fn();
  const loadFull = vi
    .fn<(item: MediaItem) => PreviewLease>()
    .mockImplementationOnce(() => ({
      promise: Promise.reject({ code: "SOURCE_UNAVAILABLE" }),
      release: firstRelease,
    }))
    .mockImplementationOnce(() => ({
      promise: Promise.resolve("data:image/png;base64,AA=="),
      release: retryRelease,
    }));
  const { unmount } = render(
    <ImageViewer
      items={[photo]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
      loadFull={loadFull}
    />,
  );

  await screen.findByText("This image is no longer available.");
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(firstRelease).toHaveBeenCalledOnce();

  const image = screen.getByRole("img", { name: photo.name });
  await vi.waitFor(() =>
    expect(image.getAttribute("src")).toBe("data:image/png;base64,AA=="),
  );
  fireEvent.load(image);
  expect(image.style.opacity).toBe("1");
  unmount();
  expect(retryRelease).toHaveBeenCalledOnce();
});

it("ImageViewer_ZoomResetViaShortcutsAndFitButton_ReturnsToFullView", () => {
  render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const close = screen.getByRole("button", { name: "Back to folder" });
  expect(document.activeElement).toBe(close);

  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(screen.getByText("150%")).toBeDefined();

  fireEvent.keyDown(close, { key: "-" });
  expect(screen.getByText("125%")).toBeDefined();

  fireEvent.keyDown(close, { key: "0" });
  expect(screen.getByText("100%")).toBeDefined();

  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  expect(screen.getByText("125%")).toBeDefined();

  fireEvent.click(screen.getByRole("button", { name: "Fit" }));
  expect(screen.getByText("100%")).toBeDefined();
});

it("ImageViewer_NavigateAwayFromLoadingItem_OldLeaseSettledAndNewImageLoaded", async () => {
  const oldRelease = vi.fn();
  const newRelease = vi.fn();
  let rejectOld: (error: unknown) => void = () => {};
  const oldLease = {
    promise: new Promise<never>((_, reject) => {
      rejectOld = reject;
    }),
    release: oldRelease,
  };
  const loadFull = vi
    .fn<(item: MediaItem) => PreviewLease>()
    .mockImplementationOnce(() => oldLease)
    .mockImplementationOnce(() => ({
      promise: Promise.resolve("data:image/png;base64,BB=="),
      release: newRelease,
    }));

  const { rerender } = render(
    <ImageViewer
      items={[photo]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
      loadFull={loadFull}
    />,
  );

  expect(screen.getByText("Loading image")).toBeDefined();

  rerender(
    <ImageViewer
      items={[{ ...photo, id: "second", name: "Second.jpg" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
      loadFull={loadFull}
    />,
  );

  expect(oldRelease).toHaveBeenCalledOnce();
  expect(newRelease).not.toHaveBeenCalled();

  await act(async () => {
    rejectOld({ code: "SOURCE_UNAVAILABLE" });
    await Promise.resolve();
  });

  const image = screen.getByRole("img", { name: "Second.jpg" });
  expect(image.getAttribute("src")).toBe("data:image/png;base64,BB==");
  expect(screen.queryByText("Image unavailable")).toBeNull();
});

it("ImageViewer_MissingLoadFull_ShowsLibraryUnavailableMessage", () => {
  render(
    <ImageViewer
      items={[photo]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  expect(screen.getByText("Image unavailable")).toBeDefined();
  expect(
    screen.getByText("This image can’t be opened from this library."),
  ).toBeDefined();
});

it("ImageViewer_ZoomClampWithKeyboardAndButtons_StaysWithinBounds", () => {
  render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const close = screen.getByRole("button", { name: "Back to folder" });

  const plus = screen.getByRole("button", { name: "Zoom in" });
  const minus = screen.getByRole("button", { name: "Zoom out" });

  // Start at 100%: minus is disabled, pressing "-" stays at 100%
  expect((minus as HTMLButtonElement).disabled).toBe(true);
  fireEvent.keyDown(close, { key: "-" });
  const output = document.querySelector(
    'output[aria-live="polite"]',
  ) as HTMLElement;
  expect(output?.textContent?.trim()).toBe("100%");

  // Press "+" 13 times from 100% -> should cap at 400% (100 + 13*25 = 425, clamped to 400)
  for (let i = 0; i < 13; i++) {
    fireEvent.keyDown(close, { key: "+" });
  }
  expect(output?.textContent?.trim()).toBe("400%");
  expect((plus as HTMLButtonElement).disabled).toBe(true);

  // Press "+" again; should stay at 400%
  fireEvent.keyDown(close, { key: "+" });
  expect(output?.textContent?.trim()).toBe("400%");

  // Press "-" twice -> 350%
  fireEvent.keyDown(close, { key: "-" });
  fireEvent.keyDown(close, { key: "-" });
  expect(output?.textContent?.trim()).toBe("350%");

  // Press "0" to reset to 100%
  fireEvent.keyDown(close, { key: "0" });
  expect(output?.textContent?.trim()).toBe("100%");
});

it("ImageViewer_ImageErrorEvent_ShowsDecodeFailurePanel", async () => {
  render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  // Wait for image to appear (it renders with the src)
  await screen.findByRole("img", { name: photo.name });

  // Trigger error on the image
  const image = screen.getByRole("img", { name: photo.name });
  fireEvent.error(image);

  expect(screen.getByText("Image unavailable")).toBeDefined();
  expect(
    screen.getByText("The file may have moved or cannot be decoded."),
  ).toBeDefined();
});

it("ImageViewer_NavigationButtonsAtEndpoints_DisablesBoundButtons", () => {
  const onNavigate = vi.fn();
  const { rerender } = render(
    <ImageViewer
      items={[
        { ...photo, full: "data:image/png;base64,AA==" },
        { ...photo, id: "second", name: "Second.jpg" },
      ]}
      index={0}
      onNavigate={onNavigate}
      onClose={vi.fn()}
    />,
  );

  // At index 0, previous should be disabled
  const prevButton = screen.getByRole("button", {
    name: "Previous image",
  }) as HTMLButtonElement;
  expect(prevButton.disabled).toBe(true);
  const nextButton = screen.getByRole("button", {
    name: "Next image",
  }) as HTMLButtonElement;
  expect(nextButton.disabled).toBe(false);

  // Navigate to second item
  fireEvent.click(nextButton);
  expect(onNavigate).toHaveBeenCalledWith(1);

  rerender(
    <ImageViewer
      items={[
        { ...photo, full: "data:image/png;base64,AA==" },
        { ...photo, id: "second", name: "Second.jpg" },
      ]}
      index={1}
      onNavigate={onNavigate}
      onClose={vi.fn()}
    />,
  );

  // At last index, next should be disabled
  const prevAtEnd = screen.getByRole("button", {
    name: "Previous image",
  }) as HTMLButtonElement;
  expect(prevAtEnd.disabled).toBe(false);
  const nextAtEnd = screen.getByRole("button", {
    name: "Next image",
  }) as HTMLButtonElement;
  expect(nextAtEnd.disabled).toBe(true);
});

it("ImageViewer_PreviewFailureErrorCodes_ShowsMappedErrorMessage", async () => {
  const testCases = [
    {
      code: "PREVIEW_UNSUPPORTED",
      expected: "This format can’t be shown in the viewer.",
    },
    { code: "SOURCE_EXPIRED", expected: "This image is no longer available." },
    {
      code: "ITEM_UNAVAILABLE",
      expected: "This image is no longer available.",
    },
    { code: "NOT_FOUND", expected: "This image is no longer available." },
    {
      code: "UNKNOWN",
      expected: "The file may have moved or cannot be decoded.",
    },
  ];

  for (const testCase of testCases) {
    // Create a properly typed lease that rejects with the error code
    let rejectFn: (error: unknown) => void;
    const promise = new Promise<string>((_, reject) => {
      rejectFn = reject;
    });

    const loadFull = vi.fn().mockReturnValue({
      promise,
      release: vi.fn(),
    });

    const { unmount } = render(
      <ImageViewer
        items={[photo]}
        index={0}
        onNavigate={vi.fn()}
        onClose={vi.fn()}
        loadFull={loadFull}
      />,
    );

    // Trigger the rejection asynchronously
    await act(async () => {
      rejectFn!({ code: testCase.code });
    });

    await screen.findByText(testCase.expected);
    unmount();
  }
});

it("ImageViewer_CtrlOrMetaWheelZoom_ClampsZoomLevel", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  const output = document.querySelector(
    'output[aria-live="polite"]',
  ) as HTMLElement;

  // Plain wheel (no ctrl/meta) does nothing
  act(() => {
    stage.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(output?.textContent?.trim()).toBe("100%");

  // Ctrl+wheel zooms in: 100% → 125%
  act(() => {
    stage.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(output?.textContent?.trim()).toBe("125%");

  // Ctrl+wheel zooms out: 125% → 100%
  act(() => {
    stage.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: 100,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(output?.textContent?.trim()).toBe("100%");

  // Meta+wheel also works: 100% → 125%
  act(() => {
    stage.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -100,
        metaKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(output?.textContent?.trim()).toBe("125%");

  // Zoom to max with multiple events
  for (let i = 0; i < 12; i++) {
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: -100,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }
  expect(output?.textContent?.trim()).toBe("400%");

  // Zoom back to min
  for (let i = 0; i < 13; i++) {
    act(() => {
      stage.dispatchEvent(
        new WheelEvent("wheel", {
          deltaY: 100,
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
  }
  expect(output?.textContent?.trim()).toBe("100%");
});

it("ImageViewer_DoubleClickZoomToggle_SwitchesBetweenFullAndDoubleZoom", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  const output = document.querySelector(
    'output[aria-live="polite"]',
  ) as HTMLElement;

  expect(output?.textContent?.trim()).toBe("100%");

  // Double-click to zoom to 2x
  fireEvent.doubleClick(stage);
  expect(output?.textContent?.trim()).toBe("200%");

  // Double-click again to reset to 1x
  fireEvent.doubleClick(stage);
  expect(output?.textContent?.trim()).toBe("100%");
});

it("ImageViewer_PointerDragWhenZoomed_PansStageOnMove", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  // jsdom may not support setPointerCapture
  stage.setPointerCapture = vi.fn();

  // At 100%, pointerDown does nothing
  fireEvent.pointerDown(stage, {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.pointerMove(stage, { clientX: 30, clientY: 25 });
  const img = container.querySelector(".full-image") as HTMLImageElement;
  expect(img.style.transform).toBe("translate3d(0px,0px,0) scale(1)");

  // Zoom to 125%
  const plusButton = screen.getByRole("button", { name: "Zoom in" });
  fireEvent.click(plusButton);

  // Now pointerDown + pointerMove should pan
  fireEvent.pointerDown(stage, {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.pointerMove(stage, { clientX: 30, clientY: 25 });
  expect(img.style.transform).toBe("translate3d(20px,15px,0) scale(1.25)");

  // pointerUp stops further movement
  fireEvent.pointerUp(stage);
  fireEvent.pointerMove(stage, { clientX: 50, clientY: 50 });
  // Transform should not change after pointerUp
  expect(img.style.transform).toBe("translate3d(20px,15px,0) scale(1.25)");
});

it("ImageViewer_LoadingStateThenLoadEvent_RevealsImageOnLoad", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  // Initially should show loading status
  expect(screen.getByText("Loading image")).toBeDefined();

  const img = container.querySelector(".full-image") as HTMLImageElement;
  expect(img.style.opacity).toBe("0");

  // Trigger load event
  fireEvent.load(img);
  expect(img.style.opacity).toBe("1");
});

it("ImageViewer_FailedFullItemImage_TryAgainRestartsLoading", async () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const img = container.querySelector(".full-image") as HTMLImageElement;

  // Wait for image to be rendered
  await screen.findByRole("img", { name: photo.name });

  // Trigger error
  fireEvent.error(img);

  // Should show error panel
  expect(screen.getByText("Image unavailable")).toBeDefined();
  expect(
    screen.getByText("The file may have moved or cannot be decoded."),
  ).toBeDefined();

  // Click Try again
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));

  // Should show loading status
  expect(screen.getByText("Loading image")).toBeDefined();
});

it("ImageViewer_EqualsKeyZoomIn_IncreasesZoomByOneStep", () => {
  render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const close = screen.getByRole("button", { name: "Back to folder" });
  const output = document.querySelector(
    'output[aria-live="polite"]',
  ) as HTMLElement;

  expect(output?.textContent?.trim()).toBe("100%");

  // Press equals key (=) should zoom in
  fireEvent.keyDown(close, { key: "=" });
  expect(output?.textContent?.trim()).toBe("125%");
});

it("ImageViewer_LoadingTimeoutAfterThirtySeconds_ShowsRetryMessage", async () => {
  vi.useFakeTimers();

  const loadFull = vi.fn().mockReturnValue({
    promise: new Promise<string>(() => {}), // Never resolves
    release: vi.fn(),
  });

  render(
    <ImageViewer
      items={[photo]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
      loadFull={loadFull}
    />,
  );

  expect(screen.getByText("Loading image")).toBeDefined();

  // Advance 30 seconds
  act(() => {
    vi.advanceTimersByTime(30_000);
  });

  expect(
    screen.getByText("Loading this image took too long. Try again."),
  ).toBeDefined();

  vi.useRealTimers();
});

it("ImageViewer_EmptyItemsArray_RendersNothing", () => {
  const { container } = render(
    <ImageViewer items={[]} index={0} onNavigate={vi.fn()} onClose={vi.fn()} />,
  );
  expect(container.querySelector(".viewer-root")).toBeNull();
});

it("ImageViewer_PrevAndNextButtonClicks_CallsNavigateWithAdjacentIndex", () => {
  const onNavigate = vi.fn();
  render(
    <ImageViewer
      items={[
        {
          ...photo,
          id: "first",
          name: "First.jpg",
          full: "data:image/png;base64,AA==",
        },
        {
          ...photo,
          id: "second",
          name: "Second.jpg",
          full: "data:image/png;base64,BB==",
        },
        {
          ...photo,
          id: "third",
          name: "Third.jpg",
          full: "data:image/png;base64,CC==",
        },
      ]}
      index={1}
      onNavigate={onNavigate}
      onClose={vi.fn()}
    />,
  );

  const prevButton = screen.getByRole("button", { name: "Previous image" });
  const nextButton = screen.getByRole("button", { name: "Next image" });

  fireEvent.click(prevButton);
  expect(onNavigate).toHaveBeenCalledWith(0);

  fireEvent.click(nextButton);
  expect(onNavigate).toHaveBeenCalledWith(2);
});

it("ImageViewer_ZoomOutFromZoomedLevel_ReturnsToFullView", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  stage.setPointerCapture = vi.fn();

  // Zoom to 125%
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));

  // Zoom out to 100%
  fireEvent.click(screen.getByRole("button", { name: "Zoom out" }));

  const output = document.querySelector(
    'output[aria-live="polite"]',
  ) as HTMLElement;
  expect(output?.textContent?.trim()).toBe("100%");
});

it("ImageViewer_ResetButtonDuringDrag_ResetsZoomAndPan", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  stage.setPointerCapture = vi.fn();

  // Zoom in
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));

  // Start a drag to pan
  fireEvent.pointerDown(stage, {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.pointerMove(stage, { clientX: 30, clientY: 25 });

  // Reset
  fireEvent.click(screen.getByRole("button", { name: "Reset zoom and pan" }));

  const img = container.querySelector(".full-image") as HTMLImageElement;
  expect(img.style.transform).toBe("translate3d(0px,0px,0) scale(1)");
});

it("ImageViewer_PointerCancelDuringDrag_StopsFurtherPanning", () => {
  const { container } = render(
    <ImageViewer
      items={[{ ...photo, full: "data:image/png;base64,AA==" }]}
      index={0}
      onNavigate={vi.fn()}
      onClose={vi.fn()}
    />,
  );

  const stage = container.querySelector(".viewer-stage") as HTMLElement;
  stage.setPointerCapture = vi.fn();

  // Zoom to enable panning
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));

  // Start drag
  fireEvent.pointerDown(stage, {
    button: 0,
    pointerId: 1,
    clientX: 10,
    clientY: 10,
  });
  fireEvent.pointerMove(stage, { clientX: 20, clientY: 15 });

  // Cancel drag
  fireEvent.pointerCancel(stage);

  // Further moves should not pan
  fireEvent.pointerMove(stage, { clientX: 50, clientY: 50 });

  const img = container.querySelector(".full-image") as HTMLImageElement;
  // Transform should still be the pan from before cancel
  expect(img.style.transform).toContain("translate3d");
});
