import type { CatalogBanner } from "./mock-catalog";

/**
 * A retry result may only replace the grid when the user is still viewing the
 * folder the retry started from. Switching libraries (or folders) keeps the
 * destination view; the originating root's counters still update.
 */
export function retryResultApplies(
  originFolderId: string | null,
  currentFolderId: string | null,
): boolean {
  return originFolderId !== null && originFolderId === currentFolderId;
}

/** Compact failure copy: one message, one useful action, no auto retry. */
export function retryFailureBanner(message: string): CatalogBanner {
  return {
    tone: "warning",
    title: message,
    detail: "Your library still shows the indexed images.",
    action: "Try again",
  };
}
