import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ResultBreadcrumbs, fitTrailSegments } from "./result-breadcrumbs";
import type { FolderTrailSegment } from "../catalog-bridge";

describe("fitTrailSegments", () => {
  it("returns 1 when length is 1", () => {
    expect(fitTrailSegments([0], 1000)).toBe(1);
  });

  it("returns all when total fits", () => {
    expect(fitTrailSegments([100, 100], 300)).toBe(2);
    expect(fitTrailSegments([100, 100, 100], 500)).toBe(3);
  });

  it("returns 2 when total exceeds and only 2 fit", () => {
    expect(fitTrailSegments([100, 100, 100], 230)).toBe(2);
  });

  it("returns 1 when only destination fits", () => {
    expect(fitTrailSegments([100, 300], 200)).toBe(1);
  });

  it("returns correct count for complex case", () => {
    expect(fitTrailSegments([200, 150, 100, 150, 100], 400)).toBe(3);
  });
});

describe("ResultBreadcrumbs", () => {
  const segments: FolderTrailSegment[] = [
    { id: "root", name: "Collection" },
    { id: "parent", name: "Trip" },
    { id: "dest", name: "Vacation" },
  ];

  it("renders destination button and ancestor buttons", () => {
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

  it("clicking destination calls onSelect with destination=true", () => {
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

  it("clicking ancestor calls onSelect with destination=false", () => {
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

  it("shows overflow control with many long segments", () => {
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

  it("clicking overflow opens popover and selecting closes it", () => {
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

  it("pointerdown outside closes popover", () => {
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

  it("pressing Escape closes popover", () => {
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

  it("handles ResizeObserver callback", () => {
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

  it("closes popover on outside pointerdown", () => {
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
