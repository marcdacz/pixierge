import type { Library } from "./model";
export function readLocalLibrary(files: File[]): {
  library: Library;
  dispose: () => void;
} {
  const supported = files.filter((file) =>
    /^image\/(jpeg|png|webp|gif|avif|bmp)$/.test(file.type),
  );
  if (!supported.length)
    throw new Error(
      "No supported images were found. Choose a folder containing JPEG, PNG, WebP, GIF, AVIF or BMP files.",
    );
  const urls: string[] = [];
  try {
    const name =
      files[0].webkitRelativePath?.split("/")[0] || "Selected folder";
    const items = supported.map((file, i) => {
      const url = URL.createObjectURL(file);
      urls.push(url);
      return {
        id: `local-${i}`,
        name: file.name,
        folderId: "field",
        thumbnail: "",
        full: url,
        sourceFile: file,
        width: 0,
        height: 0,
      };
    });
    return {
      library: {
        folders: [
          {
            id: "field",
            name,
            path: `Local folder / ${name}`,
            count: items.length,
          },
        ],
        items,
      },
      dispose: () => urls.forEach((url) => URL.revokeObjectURL(url)),
    };
  } catch (error) {
    urls.forEach((url) => URL.revokeObjectURL(url));
    throw error;
  }
}
