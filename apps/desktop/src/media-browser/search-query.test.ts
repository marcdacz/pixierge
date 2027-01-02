import { describe, expect, it } from "vitest";
import { isSearchActiveInput, parseSearchQuery } from "./search-query";
import { fitTrailSegments } from "./components/result-breadcrumbs";

// PX-03-T03: one quoted folder: clause is split out from filename text; the
// resulting fields are the approved search_items inputs.
describe("search query parsing", () => {
  it("parseSearchQuery_PlainTextQuery_ReturnsFilenameTextWithNoFolderPattern", () => {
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

  it("parseSearchQuery_LeadingQuotedFolderClause_SeparatesFolderPatternFromFilenameText", () => {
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

  it("parseSearchQuery_MisplacedOrUnclosedClause_KeepsQueryAsLiteralFilenameText", () => {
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

  it("isSearchActiveInput_EmptyInputAndEmptyFolderClause_RecognisesBothAsRequestErrorPath", () => {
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
  it("fitTrailSegments_SegmentsFitAvailableWidth_KeepsEverySegment", () => {
    expect(fitTrailSegments([60, 70, 80], 1000)).toBe(3);
  });

  it("fitTrailSegments_SegmentsExceedAvailableWidth_CollapsesFromLeftKeepingDestination", () => {
    expect(fitTrailSegments([120, 120, 120], 340)).toBe(2);
    expect(fitTrailSegments([120, 120, 120], 230)).toBe(1);
    expect(fitTrailSegments([300], 100)).toBe(1);
  });
});
