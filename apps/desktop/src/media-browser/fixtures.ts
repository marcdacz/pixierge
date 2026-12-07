import type { Library, LibraryAdapter, MediaFolder } from "./model";
const names = [
  "Alpine morning",
  "Still water",
  "Forest companions",
  "Into the green",
  "Evening light",
  "Open country",
  "Woodland",
  "The long way home",
  "Quiet shore",
  "Lake district",
  "After dark",
  "Wild valley",
];
export function createLibrary(count = 72, folderDepth: 5 | 8 = 5): Library {
  const deepFolders: MediaFolder[] =
    folderDepth === 8
      ? [
          {
            id: "alpine-ridge",
            parentId: "alpine-camp",
            name: "North ridge",
            path: "Field notes / Alpine / 2026 / December / Camp / North ridge",
            count: Math.floor((count + 5) / 12),
          },
          {
            id: "alpine-day",
            parentId: "alpine-ridge",
            name: "Day 1",
            path: "Field notes / Alpine / 2026 / December / Camp / North ridge / Day 1",
            count: Math.floor((count + 5) / 12),
          },
          {
            id: "alpine-originals",
            parentId: "alpine-day",
            name: "Originals",
            path: "Field notes / Alpine / 2026 / December / Camp / North ridge / Day 1 / Originals",
            count: Math.floor((count + 5) / 12),
          },
        ]
      : [];
  return {
    folders: [
      {
        id: "field",
        name: "Field notes",
        path: "Media / Field notes",
        count,
      },
      {
        id: "alpine",
        parentId: "field",
        name: "Alpine",
        path: "Field notes / Alpine",
        count: Math.ceil(count / 3),
      },
      {
        id: "coast",
        parentId: "field",
        name: "Coast",
        path: "Field notes / Coast",
        count: Math.ceil((count - 1) / 3),
      },
      {
        id: "forest",
        parentId: "field",
        name: "Forest",
        path: "Field notes / Forest",
        count: Math.floor(count / 3),
      },
      {
        id: "alpine-year",
        parentId: "alpine",
        name: "2026",
        path: "Field notes / Alpine / 2026",
        count: Math.floor((count + 5) / 12),
      },
      {
        id: "alpine-month",
        parentId: "alpine-year",
        name: "December",
        path: "Field notes / Alpine / 2026 / December",
        count: Math.floor((count + 5) / 12),
      },
      {
        id: "alpine-camp",
        parentId: "alpine-month",
        name: "Camp",
        path: "Field notes / Alpine / 2026 / December / Camp",
        count: Math.floor((count + 5) / 12),
      },
      ...deepFolders,
    ],
    items: Array.from({ length: count }, (_, i) => ({
      id: `image-${i}`,
      name: `${names[i % 12]} ${String(Math.floor(i / 12) + 1).padStart(2, "0")}.jpg`,
      folderId:
        i % 12 === 6
          ? folderDepth === 8
            ? "alpine-originals"
            : "alpine-camp"
          : ["alpine", "coast", "forest"][i % 3],
      thumbnail: `/photos/${i % 12}-thumb.jpg`,
      full: `/photos/${i % 12}-full.jpg`,
      width: 2400,
      height: 1600,
    })),
  };
}
export const demoAdapter: LibraryAdapter = {
  chooseFolder(signal) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve(createLibrary());
      }, 450);
      const abort = () => {
        clearTimeout(timer);
        reject(new DOMException("Cancelled", "AbortError"));
      };
      signal.addEventListener("abort", abort, { once: true });
    });
  },
};
export const deniedAdapter: LibraryAdapter = {
  chooseFolder: async () => {
    throw new Error(
      "This folder could not be read. Check its permissions or choose another folder.",
    );
  },
};
