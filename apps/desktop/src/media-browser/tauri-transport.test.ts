import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { hasCatalogHost } from "./tauri-transport";

describe("tauri-transport hasCatalogHost", () => {
  it("returns true when document token is set", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = "tok";
    expect(hasCatalogHost()).toBe(true);
  });

  it("returns false when document token is undefined", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = undefined;
    expect(hasCatalogHost()).toBe(false);
  });

  it("returns false when document token is empty string", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = "";
    expect(hasCatalogHost()).toBe(false);
  });

  it("returns false when document token is not a string", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = 42;
    expect(hasCatalogHost()).toBe(false);
  });
});
