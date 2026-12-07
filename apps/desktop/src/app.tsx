import { MediaBrowserSession } from "./media-browser/browser";
const emptyLibrary = { folders: [], items: [] };
export function App() {
  return (
    <MediaBrowserSession
      initialLibrary={emptyLibrary}
      initialState="empty"
      persistTheme
    />
  );
}
