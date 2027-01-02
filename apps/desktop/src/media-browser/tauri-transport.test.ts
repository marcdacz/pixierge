import { describe, it, expect, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

import { hasCatalogHost } from "./tauri-transport";

describe("tauri-transport hasCatalogHost", () => {
  it("hasCatalogHost_DocumentTokenSet_ReturnsTrue", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = "tok";
    expect(hasCatalogHost()).toBe(true);
  });

  it("hasCatalogHost_DocumentTokenUndefined_ReturnsFalse", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = undefined;
    expect(hasCatalogHost()).toBe(false);
  });

  it("hasCatalogHost_DocumentTokenEmptyString_ReturnsFalse", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = "";
    expect(hasCatalogHost()).toBe(false);
  });

  it("hasCatalogHost_DocumentTokenNotString_ReturnsFalse", () => {
    (globalThis as any).__PIXIERGE_DOCUMENT_TOKEN__ = 42;
    expect(hasCatalogHost()).toBe(false);
  });
});
