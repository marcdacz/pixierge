import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useTheme } from "./use-theme";
afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});
it("restores a valid saved theme and persists toggling", () => {
  localStorage.setItem("pixierge.theme", "light");
  const { result } = renderHook(() => useTheme("dark", true));
  expect(result.current.theme).toBe("light");
  act(() => result.current.toggleTheme());
  expect(result.current.theme).toBe("dark");
  expect(localStorage.getItem("pixierge.theme")).toBe("dark");
});
it("keeps Storybook themes deterministic and follows changed theme args", () => {
  localStorage.setItem("pixierge.theme", "light");
  const { result, rerender } = renderHook(
    ({ theme }: { theme: "dark" | "light" }) => useTheme(theme),
    { initialProps: { theme: "dark" } },
  );
  expect(result.current.theme).toBe("dark");
  act(() => result.current.toggleTheme());
  expect(localStorage.getItem("pixierge.theme")).toBe("light");
  rerender({ theme: "light" });
  expect(result.current.theme).toBe("light");
  rerender({ theme: "dark" });
  expect(result.current.theme).toBe("dark");
});
it("ignores invalid preferences and keeps working when storage is unavailable", () => {
  localStorage.setItem("pixierge.theme", "invalid");
  const { result } = renderHook(() => useTheme("dark", true));
  expect(result.current.theme).toBe("dark");
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Denied", "SecurityError");
  });
  act(() => result.current.toggleTheme());
  expect(result.current.theme).toBe("light");
});
it("uses the default when reading storage is denied", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new DOMException("Denied", "SecurityError");
  });
  const { result } = renderHook(() => useTheme("dark", true));
  expect(result.current.theme).toBe("dark");
});
