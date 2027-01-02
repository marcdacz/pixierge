import { describe, it, expect, vi } from "vitest";
import { readLocalLibrary } from "./local-library";

describe("readLocalLibrary", () => {
  it("readLocalLibrary_NoSupportedImages_ThrowsError", () => {
    const unsupported = [new File(["x"], "test.txt", { type: "text/plain" })];
    expect(() => readLocalLibrary(unsupported)).toThrow(
      "No supported images were found. Choose a folder containing JPEG, PNG, WebP, GIF, AVIF or BMP files.",
    );
  });

  it("readLocalLibrary_MixedFileTypes_KeepsOnlySupportedImages", () => {
    const files = [
      new File(["x"], "test.txt", { type: "text/plain" }),
      new File(["x"], "image1.jpg", { type: "image/jpeg" }),
      new File(["x"], "doc.pdf", { type: "application/pdf" }),
      new File(["x"], "image2.png", { type: "image/png" }),
    ];
    const result = readLocalLibrary(files);
    expect(result.library.items).toHaveLength(2);
    expect(result.library.items[0].name).toBe("image1.jpg");
    expect(result.library.items[1].name).toBe("image2.png");
  });

  it("readLocalLibrary_FileWithRelativePath_DerivesFolderNameFromPath", () => {
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    Object.defineProperty(file, "webkitRelativePath", {
      value: "Trip/a.jpg",
    });
    const result = readLocalLibrary([file]);
    expect(result.library.folders[0].name).toBe("Trip");
    expect(result.library.folders[0].path).toBe("Local folder / Trip");
  });

  it("readLocalLibrary_FileWithoutRelativePath_UsesSelectedFolderName", () => {
    const file = new File(["x"], "a.jpg", { type: "image/jpeg" });
    const result = readLocalLibrary([file]);
    expect(result.library.folders[0].name).toBe("Selected folder");
    expect(result.library.folders[0].path).toBe(
      "Local folder / Selected folder",
    );
  });

  it("readLocalLibrary_DisposeLibrary_RevokesAllObjectUrls", () => {
    let urlCounter = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => `blob:${urlCounter++}`),
      revokeObjectURL: vi.fn(),
    });

    const files = [
      new File(["x"], "a.jpg", { type: "image/jpeg" }),
      new File(["x"], "b.png", { type: "image/png" }),
    ];
    Object.defineProperty(files[0], "webkitRelativePath", {
      value: "test/a.jpg",
    });

    const result = readLocalLibrary(files);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();

    result.dispose();
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:0");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:1");

    vi.unstubAllGlobals();
  });

  it("readLocalLibrary_SingleSupportedFile_CreatesExpectedFolderAndItemStructure", () => {
    const file = new File(["x"], "photo.jpg", { type: "image/jpeg" });
    Object.defineProperty(file, "webkitRelativePath", {
      value: "Vacation/photo.jpg",
    });
    const result = readLocalLibrary([file]);

    expect(result.library.folders).toHaveLength(1);
    expect(result.library.folders[0]).toMatchObject({
      id: "field",
      name: "Vacation",
      path: "Local folder / Vacation",
      count: 1,
    });

    expect(result.library.items).toHaveLength(1);
    expect(result.library.items[0]).toMatchObject({
      id: "local-0",
      name: "photo.jpg",
      folderId: "field",
      width: 0,
      height: 0,
      sourceFile: file,
    });
    expect(result.library.items[0].full).toMatch(/^blob:/);
  });

  it("readLocalLibrary_AllSupportedImageTypes_KeepsAllSixItems", () => {
    const files = [
      new File(["x"], "a.jpg", { type: "image/jpeg" }),
      new File(["x"], "b.png", { type: "image/png" }),
      new File(["x"], "c.webp", { type: "image/webp" }),
      new File(["x"], "d.gif", { type: "image/gif" }),
      new File(["x"], "e.avif", { type: "image/avif" }),
      new File(["x"], "f.bmp", { type: "image/bmp" }),
    ];
    const result = readLocalLibrary(files);
    expect(result.library.items).toHaveLength(6);
  });

  it("readLocalLibrary_ObjectUrlCreationFails_RevokesAlreadyCreatedUrls", () => {
    let callCount = 0;
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn(() => {
        callCount++;
        if (callCount > 1) throw new Error("Failed to create URL");
        return `blob:${callCount}`;
      }),
      revokeObjectURL: vi.fn(),
    });

    const files = [
      new File(["x"], "a.jpg", { type: "image/jpeg" }),
      new File(["x"], "b.png", { type: "image/png" }),
    ];

    expect(() => readLocalLibrary(files)).toThrow("Failed to create URL");
    expect(URL.revokeObjectURL).toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});
