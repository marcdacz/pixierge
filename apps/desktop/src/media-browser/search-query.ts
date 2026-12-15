// Parsing for the single header search field.
//
// A leading quoted `folder:"<pattern>"` clause selects the optional folder
// pattern; the remaining text is filename text. Everything else is literal
// filename text (including `folder:` elsewhere and unclosed quotes).

export const SEARCH_DEBOUNCE_MS = 220;

export type ParsedSearchQuery = {
  /** Trimmed input as typed (used for restore and announcements). */
  raw: string;
  filenameText: string | null;
  folderPattern: string | null;
};

const FOLDER_CLAUSE = /^folder:"([^"]*)"(?:\s+([\s\S]*))?$/;

export function parseSearchQuery(input: string): ParsedSearchQuery {
  const raw = input.trim();
  if (!raw) return { raw: "", filenameText: null, folderPattern: null };
  const match = FOLDER_CLAUSE.exec(raw);
  if (match) {
    const folderPattern = match[1];
    const rest = (match[2] ?? "").trim();
    return {
      raw,
      filenameText: rest || null,
      folderPattern,
    };
  }
  return { raw, filenameText: raw, folderPattern: null };
}

/** Whitespace-only input is not a search; it restores direct browse. */
export function isSearchActiveInput(input: string): boolean {
  return input.trim().length > 0;
}
