import { FolderOpen } from "lucide-react";
import { Button } from "@pixierge/ui";
import type { MediaFolder } from "../model";

/** Direct child folders of the selected folder, never descendants. */
export const FOLDER_TILE_LIMIT = 12;

export function FolderTiles({
  folders,
  onOpen,
  max = FOLDER_TILE_LIMIT,
}: {
  folders: MediaFolder[];
  onOpen: (folderId: string) => void;
  max?: number;
}) {
  return (
    <div className="folder-tiles">
      {folders.slice(0, max).map((folder) => (
        <Button
          key={folder.id}
          className="folder-tile"
          title={folder.name}
          aria-label={`${folder.name} ${folder.count.toLocaleString()} ${folder.count === 1 ? "image" : "images"}`}
          onClick={() => onOpen(folder.id)}
        >
          <FolderOpen size={20} aria-hidden="true" />
          <span className="folder-tile-text">
            <strong className="folder-tile-name">{folder.name}</strong>
            <small>
              {folder.count.toLocaleString()}{" "}
              {folder.count === 1 ? "image" : "images"}
            </small>
          </span>
        </Button>
      ))}
    </div>
  );
}
