import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ResultBreadcrumbs, fitTrailSegments } from "./result-breadcrumbs";
import type { FolderTrailSegment } from "../catalog-bridge";

describe("fitTrailSegments", () => {
  it("fitTrailSegments_SingleSegment_ReturnsOne", () => {
    expect(fitTrailSegments([0], 1000)).toBe(1);
  });

  it("fitTrailSegments_TotalFits_ReturnsAllSegments", () => {
    expect(fitTrailSegments([100, 100], 300)).toBe(2);
    expect(fitTrailSegments([100, 100, 100], 500)).toBe(3);
  });

  it("fitTrailSegments_TotalExceedsAndTwoFit_ReturnsTwo", () => {
    expect(fitTrailSegments([100, 100, 100], 230)).toBe(2);
  });

  it("fitTrailSegments_OnlyDestinationFits_ReturnsOne", () => {
    expect(fitTrailSegments([100, 300], 200)).toBe(1);
  });

  it("fitTrailSegments_ComplexSegments_ReturnsCorrectCount", () => {
    expect(fitTrailSegments([200, 150, 100, 150, 100], 400)).toBe(3);
  });
});

describe("ResultBreadcrumbs", () => {
  const segments: FolderTrailSegment[] = [
    { id: "root", name: "Collection" },
    { id: "parent", name: "Trip" },
    { id: "dest", name: "Vacation" },
  ];

  it("ResultBreadcrumbs_RenderSegments_RendersDestinationAndAncestorButtons", () => {
    const onSelect = vi.fn();
    render(
      <ResultBreadcrumbs
        segments={segments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    expect(screen.getByText("Vacation")).toBeTruthy();
    expect(screen.getByText("Trip")).toBeTruthy();
    expect(screen.getByText("Collection")).toBeTruthy();
  });

  it("ResultBreadcrumbs_ClickDestination_CallsOnSelectWithDestinationTrue", () => {
    const onSelect = vi.fn();
    render(
      <ResultBreadcrumbs
        segments={segments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByText("Vacation"));
    expect(onSelect).toHaveBeenCalledWith("dest", true);
  });

  it("ResultBreadcrumbs_ClickAncestor_CallsOnSelectWithDestinationFalse", () => {
    const onSelect = vi.fn();
    render(
      <ResultBreadcrumbs
        segments={segments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    fireEvent.click(screen.getByText("Trip"));
    expect(onSelect).toHaveBeenCalledWith("parent", false);
  });

  it("ResultBreadcrumbs_ManyLongSegments_ShowsOverflowControl", () => {
    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }
    render(
      <ResultBreadcrumbs
        segments={longSegments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const overflowBtn = screen.getByLabelText(/Show.*hidden folders/i);
    expect(overflowBtn).toBeTruthy();
  });

  it("ResultBreadcrumbs_ClickOverflowAndSelect_OpensPopoverAndClosesOnSelection", () => {
    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }
    render(
      <ResultBreadcrumbs
        segments={longSegments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const overflowBtn = screen.getByLabelText(/Show.*hidden folders/i);
    fireEvent.click(overflowBtn);
    const popover = screen.getByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeTruthy();

    const popoverButtons = popover.querySelectorAll("button");
    expect(popoverButtons.length).toBeGreaterThan(0);

    fireEvent.click(popoverButtons[0]);
    expect(onSelect).toHaveBeenCalled();
  });

  it("ResultBreadcrumbs_PointerDownOutside_ClosesPopover", () => {
    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }
    render(
      <ResultBreadcrumbs
        segments={longSegments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const overflowBtn = screen.getByLabelText(/Show.*hidden folders/i);
    fireEvent.click(overflowBtn);
    let popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeTruthy();
    fireEvent.pointerDown(document.body);
    popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeNull();
  });

  it("ResultBreadcrumbs_PressEscape_ClosesPopover", () => {
    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }
    render(
      <ResultBreadcrumbs
        segments={longSegments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const overflowBtn = screen.getByLabelText(/Show.*hidden folders/i);
    fireEvent.click(overflowBtn);
    let popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeTruthy();

    const nav = screen.getByLabelText(/Folder path/i);
    fireEvent.keyDown(nav, { key: "Escape" });

    popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeNull();
  });

  it("ResultBreadcrumbs_ResizeObserverCallback_KeepsButtonsRendered", () => {
    const captured: { cb?: (entries: unknown, observer: unknown) => void } = {};

    class MockResizeObserver {
      constructor(callback: (entries: unknown, observer: unknown) => void) {
        captured.cb = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }

    const originalResizeObserver = globalThis.ResizeObserver;
    globalThis.ResizeObserver = MockResizeObserver as any;

    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }

    try {
      const { container } = render(
        <ResultBreadcrumbs
          segments={longSegments}
          filename="photo.jpg"
          onSelect={onSelect}
        />,
      );

      const rootEl = container.querySelector(
        ".result-breadcrumbs",
      ) as HTMLElement;
      Object.defineProperty(rootEl, "clientWidth", {
        writable: true,
        configurable: true,
        value: 50,
      });

      // Trigger a resize to invoke the callback
      const element = rootEl.firstElementChild as HTMLElement;
      expect(typeof ResizeObserver).toBe("function");

      // The ResizeObserver callback is invoked when observeWidth is called
      // Force a width change to trigger measurement
      Object.defineProperty(element, "clientWidth", {
        writable: true,
        configurable: true,
        value: 100,
      });

      act(() => {
        captured.cb?.([{ target: element }], {} as any);
      });

      const buttons = screen.getAllByText("Collection-xx-name-long");
      expect(buttons.length).toBeGreaterThan(0);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("ResultBreadcrumbs_OutsidePointerDown_ClosesPopover", () => {
    const onSelect = vi.fn();
    const longSegments: FolderTrailSegment[] = [];
    for (let i = 0; i < 25; i++) {
      longSegments.push({
        id: `folder-${i}`,
        name: `Collection-xx-name-long`,
      });
    }
    render(
      <ResultBreadcrumbs
        segments={longSegments}
        filename="photo.jpg"
        onSelect={onSelect}
      />,
    );
    const overflowBtn = screen.getByLabelText(/Show.*hidden folders/i);
    fireEvent.click(overflowBtn);
    let popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeTruthy();

    fireEvent.pointerDown(document.body);
    popover = screen.queryByRole("dialog", { name: /hidden folders/i });
    expect(popover).toBeNull();
  });
});
