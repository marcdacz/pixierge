import { MediaBrowserSession } from "./media-browser/browser";
import { hasCatalogHost } from "./media-browser/tauri-transport";
const emptyLibrary = { folders: [], items: [] };
export function App() {
  // The packaged host injects the document token before the page loads. A plain
  // browser (Vite preview, Playwright) has no host, so the existing local-file
  // boundary stays available there and is never the shipped path.
  return (
    <MediaBrowserSession
      initialLibrary={emptyLibrary}
      initialState="empty"
      persistTheme
      catalog={hasCatalogHost()}
    />
  );
}
