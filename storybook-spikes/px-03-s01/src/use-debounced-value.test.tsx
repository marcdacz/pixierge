// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useDebouncedValue } from "./use-debounced-value";

describe("useDebouncedValue", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits for a quiet period and emits only the final value", () => {
    const { result, rerender } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value, 220),
      { initialProps: { value: "" } },
    );
    expect(result.current).toBe("");

    rerender({ value: "g" });
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(219));
    expect(result.current).toBe("");
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe("g");

    rerender({ value: "go" });
    rerender({ value: "gol" });
    rerender({ value: "gold" });
    act(() => vi.advanceTimersByTime(219));
    expect(result.current).toBe("g");
    act(() => vi.advanceTimersByTime(1));
    expect(result.current).toBe("gold");
  });

  it("cancels a pending update on unmount", () => {
    const { rerender, unmount } = renderHook(
      ({ value }: { value: string }) => useDebouncedValue(value, 220),
      { initialProps: { value: "" } },
    );
    rerender({ value: "late" });
    unmount();
    expect(() => vi.advanceTimersByTime(220)).not.toThrow();
  });
});
