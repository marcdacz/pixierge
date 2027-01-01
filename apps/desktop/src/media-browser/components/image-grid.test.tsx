import { describe, expect, it, vi, afterEach } from "vitest";
import {
  fireEvent,
  render,
  screen,
  act,
  cleanup,
} from "@testing-library/react";
import { ImageGrid } from "./image-grid";
import { CatalogError } from "../catalog-bridge";
import type { MediaItem } from "../model";
import type { PreviewCache, PreviewLease } from "../catalog-preview";

const items: MediaItem[] = Array.from({ length: 6 }, (_, i) => ({
  id: `item-${i}`,
  name: `Photo ${i + 1}.jpg`,
  folderId: "album",
  thumbnail: "",
  full: "",
  width: 800,
  height: 600,
}));

describe("ImageGrid", () => {
  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("handles long press with onBegin and suppresses next click", async () => {
    vi.useFakeTimers();
    const onOpen = vi.fn();
    const onBegin = vi.fn();
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={onOpen}
        restoreId={null}
        onBegin={onBegin}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    fireEvent.pointerDown(tile, {
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: 0,
    });

    await act(async () => {
      vi.advanceTimersByTime(500);
    });

    expect(onBegin).toHaveBeenCalledWith("item-0");

    fireEvent.click(tile);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("cancels long press on pointerUp before timeout", () => {
    vi.useFakeTimers();
    const onBegin = vi.fn();
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onBegin={onBegin}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    fireEvent.pointerDown(tile, {
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerUp(tile);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onBegin).not.toHaveBeenCalled();
  });

  it("cancels long press on pointerMove beyond threshold", () => {
    vi.useFakeTimers();
    const onBegin = vi.fn();
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onBegin={onBegin}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    fireEvent.pointerDown(tile, {
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    fireEvent.pointerMove(tile, { clientX: 20, clientY: 0 });

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onBegin).not.toHaveBeenCalled();
  });

  it("does not start long press with mouse or selecting mode", () => {
    vi.useFakeTimers();
    const onBegin = vi.fn();
    const { rerender } = render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onBegin={onBegin}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    fireEvent.pointerDown(tile, {
      pointerType: "mouse",
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onBegin).not.toHaveBeenCalled();

    rerender(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        selecting={true}
        onBegin={onBegin}
      />,
    );
    fireEvent.pointerDown(tile, {
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(onBegin).not.toHaveBeenCalled();
  });

  it("prevents contextmenu default after long press", () => {
    vi.useFakeTimers();
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onBegin={vi.fn()}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    fireEvent.pointerDown(tile, {
      pointerType: "touch",
      button: 0,
      clientX: 0,
      clientY: 0,
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });

    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    tile.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("does not prevent contextmenu without long press", () => {
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onBegin={vi.fn()}
      />,
    );

    const tile = screen.getByLabelText("Open Photo 1.jpg");
    const event = new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
    });
    tile.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
  });

  it("navigates with arrow keys and Home/End", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    const onOpen = vi.fn();
    render(
      <ImageGrid items={items} size={100} onOpen={onOpen} restoreId={null} />,
    );

    const tiles = screen.getAllByRole("button", { name: /Open Photo/ });
    const first = tiles[0];
    const second = tiles[1];

    act(() => {
      first.focus();
    });
    fireEvent.keyDown(first, { key: "ArrowRight" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(document.activeElement).toBe(second);

    fireEvent.keyDown(second, { key: "Home" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "End" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(document.activeElement).toBe(tiles[tiles.length - 1]);
  });

  it("stays at bounds with ArrowUp and ArrowLeft", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    render(
      <ImageGrid items={items} size={100} onOpen={vi.fn()} restoreId={null} />,
    );

    const tiles = screen.getAllByRole("button", { name: /Open Photo/ });
    const first = tiles[0];

    act(() => {
      first.focus();
    });
    fireEvent.keyDown(first, { key: "ArrowUp" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "ArrowLeft" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });
    expect(document.activeElement).toBe(first);
  });

  it("restores focus to specified tile", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    const onRestoreFocus = vi.fn();
    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId="item-2"
        onRestoreFocus={onRestoreFocus}
      />,
    );

    const tiles = screen.getAllByRole("button", { name: /Open Photo/ });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(document.activeElement).toBe(tiles[2]);
    expect(onRestoreFocus).toHaveBeenCalledWith("item-2");
  });

  it("shows thumbnail error labels for unsupported and too-large previews", async () => {
    const makeCache = (code: string): PreviewCache =>
      ({
        acquire: () => ({
          promise: Promise.reject(
            new CatalogError({ code, message: "x", retryable: false }),
          ),
          release: () => {},
        }),
        dispose: () => {},
        acquireFull: (input: any) => ({
          promise: Promise.reject(
            new CatalogError({ code, message: "x", retryable: false }),
          ),
          release: () => {},
        }),
      }) as unknown as PreviewCache;

    const itemsWithPreview: MediaItem[] = [
      {
        id: "p1",
        name: "Photo A.jpg",
        folderId: "album",
        thumbnail: "",
        full: "",
        width: 800,
        height: 600,
        previewId: "p1",
        extension: "jpg",
      },
    ];

    render(
      <ImageGrid
        items={itemsWithPreview}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        previewCache={makeCache("PREVIEW_UNSUPPORTED")}
      />,
    );

    await screen.findByText("No preview");

    cleanup();

    render(
      <ImageGrid
        items={itemsWithPreview}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        previewCache={makeCache("PREVIEW_TOO_LARGE")}
      />,
    );

    await screen.findByText("Preview too large");
  });

  it("does not throw when restoreId not found", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    render(
      <ImageGrid
        items={items}
        size={100}
        onOpen={vi.fn()}
        restoreId="missing-id"
      />,
    );

    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    // Should not throw, and should not focus any tile
    expect(document.activeElement).not.toBe(screen.getAllByRole("button")[0]);
  });

  it("ignores ArrowRight on region target not tile", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    render(
      <ImageGrid items={items} size={100} onOpen={vi.fn()} restoreId={null} />,
    );

    const region = screen.getByRole("region", { name: "Images" });
    const initialActive = document.activeElement;

    fireEvent.keyDown(region, { key: "ArrowRight" });

    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(document.activeElement).toBe(initialActive);
  });

  it("navigates by column count with ArrowDown and ArrowUp on first tile", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    render(
      <ImageGrid items={items} size={100} onOpen={vi.fn()} restoreId={null} />,
    );

    const tiles = screen.getAllByRole("button", { name: /Open Photo/ });
    const first = tiles[0];

    act(() => {
      first.focus();
    });

    // ArrowDown should move by column count (actual column count depends on rendered width)
    fireEvent.keyDown(first, { key: "ArrowDown" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    // Should move to a tile with higher index (column count is dynamic based on viewport)
    const activeAfterDown = document.activeElement as Element;
    expect(activeAfterDown).not.toBe(first);
    expect(tiles).toContain(activeAfterDown);

    // ArrowUp should move back
    fireEvent.keyDown(activeAfterDown as HTMLElement, { key: "ArrowUp" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(document.activeElement).toBe(first);
  });

  it("ignores unknown keys like Enter", async () => {
    if (typeof globalThis.requestAnimationFrame === "undefined") {
      globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
        cb(0);
        return 0;
      }) as any;
      globalThis.cancelAnimationFrame = (() => {}) as any;
    }

    render(
      <ImageGrid items={items} size={100} onOpen={vi.fn()} restoreId={null} />,
    );

    const tiles = screen.getAllByRole("button", { name: /Open Photo/ });
    const first = tiles[0];

    act(() => {
      first.focus();
    });

    fireEvent.keyDown(first, { key: "Enter" });
    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    expect(document.activeElement).toBe(first);
  });

  it("handles scroll event without error", async () => {
    const rafSpy = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    globalThis.requestAnimationFrame = rafSpy;
    globalThis.cancelAnimationFrame = vi.fn();

    render(
      <ImageGrid items={items} size={100} onOpen={vi.fn()} restoreId={null} />,
    );

    const region = screen.getByRole("region", { name: "Images" });

    // Should not throw
    fireEvent.scroll(region);

    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    // Assert rAF was called (scroll schedules measure)
    expect(rafSpy).toHaveBeenCalled();
  });

  it("restores focus to tile at index 60 with 80 items", async () => {
    const manyItems: MediaItem[] = Array.from({ length: 80 }, (_, i) => ({
      id: `item-${i}`,
      name: `Photo ${i + 1}.jpg`,
      folderId: "album",
      thumbnail: "",
      full: "",
      width: 800,
      height: 600,
    }));

    const onRestoreFocus = vi.fn();
    const { rerender } = render(
      <ImageGrid
        items={manyItems}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
        onRestoreFocus={onRestoreFocus}
      />,
    );

    // Rerender with restoreId set to index 60
    rerender(
      <ImageGrid
        items={manyItems}
        size={100}
        onOpen={vi.fn()}
        restoreId="item-60"
        onRestoreFocus={onRestoreFocus}
      />,
    );

    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    // Assert focus moved to restored tile
    const restoredTile = screen.getByLabelText("Open Photo 61.jpg");
    expect(document.activeElement).toBe(restoredTile);
    expect(onRestoreFocus).toHaveBeenCalledWith("item-60");
  });

  it("keyboard End key moves focus to last tile", async () => {
    const keyboardItems: MediaItem[] = Array.from({ length: 5 }, (_, i) => ({
      id: `item-${i}`,
      name: `Photo ${i + 1}.jpg`,
      folderId: "album",
      thumbnail: "",
      full: "",
      width: 800,
      height: 600,
    }));

    render(
      <ImageGrid
        items={keyboardItems}
        size={100}
        onOpen={vi.fn()}
        restoreId={null}
      />,
    );

    const firstTile = screen.getByLabelText("Open Photo 1.jpg");
    firstTile.focus();

    // Press End key on first tile
    fireEvent.keyDown(firstTile, { key: "End" });

    await act(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => resolve()),
      );
    });

    // Assert focus moved to last tile
    const lastTile = screen.getByLabelText("Open Photo 5.jpg");
    expect(document.activeElement).toBe(lastTile);
  });
});
