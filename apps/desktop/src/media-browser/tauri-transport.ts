import { createCatalogBridge, type Transport } from "./catalog-bridge";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

// The only module that knows the Tauri JS API. Tests inject a fake transport
// into createCatalogBridge instead of importing this file.

const transport: Transport = {
  invoke: (command, args) => invoke(command, args),
  listen: async (event, handler) =>
    listen(event, (payload) => handler(payload.payload)),
};

function readDocumentToken(): string | null {
  const token = (globalThis as { __PIXIERGE_DOCUMENT_TOKEN__?: unknown })
    .__PIXIERGE_DOCUMENT_TOKEN__;
  return typeof token === "string" && token.length > 0 ? token : null;
}

/** Whether this page is running inside the shipped host. */
export function hasCatalogHost(): boolean {
  return readDocumentToken() !== null;
}

/** One bridge instance per renderer process. */
export const catalog = createCatalogBridge(transport, readDocumentToken);
