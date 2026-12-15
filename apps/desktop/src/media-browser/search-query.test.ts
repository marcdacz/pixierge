import { describe, expect, it } from "vitest";
import { isSearchActiveInput, parseSearchQuery } from "./search-query";
import { fitTrailSegments } from "./components/result-breadcrumbs";

// PX-03-T03: one quoted folder: clause is split out from filename text; the
// resulting fields are the approved search_items inputs.
describe("search query parsing", () => {
  it("treats plain text as filename text only", () => {
    expect(parseSearchQuery("  mountain  ")).toEqual({
      raw: "mountain",
      filenameText: "mountain",
      folderPattern: null,
    });
    expect(parseSearchQuery("100%_done\\x")).toEqual({
      raw: "100%_done\\x",
      filenameText: "100%_done\\x",
      folderPattern: null,
    });
  });

  it("splits a leading quoted folder clause from filename text", () => {
    expect(parseSearchQuery('folder:"Alp*" mountain')).toEqual({
      raw: 'folder:"Alp*" mountain',
      filenameText: "mountain",
      folderPattern: "Alp*",
    });
    expect(parseSearchQuery('folder:"Alpine/20*"')).toEqual({
      raw: 'folder:"Alpine/20*"',
      filenameText: null,
      folderPattern: "Alpine/20*",
    });
    expect(parseSearchQuery('  folder:"Alp*"   sun set  ')).toEqual({
      raw: 'folder:"Alp*"   sun set',
      filenameText: "sun set",
      folderPattern: "Alp*",
    });
  });

  it("keeps literal text when the clause is not at the start or unclosed", () => {
    expect(parseSearchQuery('mountain folder:"Alp*"')).toEqual({
      raw: 'mountain folder:"Alp*"',
      filenameText: 'mountain folder:"Alp*"',
      folderPattern: null,
    });
    expect(parseSearchQuery('folder:"Alp*')).toEqual({
      raw: 'folder:"Alp*',
      filenameText: 'folder:"Alp*',
      folderPattern: null,
    });
  });

  it("recognises empty input and an empty folder clause as a request error path", () => {
    expect(isSearchActiveInput("   ")).toBe(false);
    expect(isSearchActiveInput("mountain")).toBe(true);
    expect(parseSearchQuery('folder:""')).toEqual({
      raw: 'folder:""',
      filenameText: null,
      folderPattern: "",
    });
  });
});

// Width collapse: keep the destination last, put dropped ancestors behind the
// overflow trigger, and show every segment when it fits.
describe("result breadcrumb width fitting", () => {
  it("keeps every segment when they fit", () => {
    expect(fitTrailSegments([60, 70, 80], 1000)).toBe(3);
  });

  it("collapses from the left and keeps the destination", () => {
    expect(fitTrailSegments([120, 120, 120], 340)).toBe(2);
    expect(fitTrailSegments([120, 120, 120], 230)).toBe(1);
    expect(fitTrailSegments([300], 100)).toBe(1);
  });
});
