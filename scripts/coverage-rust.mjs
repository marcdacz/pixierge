import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { root, environment } from "./preflight.mjs";

/**
 * Scan a Rust source file for #[cfg(test)] items and return masked ranges.
 * Uses a proper whole-source lexer that tracks state across lines.
 * Returns array of [startLine, endLine] (1-indexed, inclusive).
 */
export function cfgTestRanges(source) {
  const ranges = [];
  const len = source.length;
  let pos = 0;
  let line = 1;

  function advance(n = 1) {
    for (let i = 0; i < n && pos < len; i++) {
      if (source[pos] === "\n") line++;
      pos++;
    }
  }

  function peek(offset = 0) {
    return source[pos + offset] || "";
  }

  function matchString(start, terminator, escapes) {
    let p = start;
    while (p < len) {
      if (source[p] === terminator) return p + 1;
      if (escapes && source[p] === "\\") p++;
      p++;
    }
    return -1;
  }

  function skipWhitespaceAndComments() {
    while (pos < len) {
      const char = peek();

      // Whitespace
      if (char === " " || char === "\t" || char === "\r" || char === "\n") {
        advance();
        continue;
      }

      // Line comment
      if (char === "/" && peek(1) === "/") {
        while (pos < len && peek() !== "\n") advance();
        continue;
      }

      // Block comment
      if (char === "/" && peek(1) === "*") {
        advance(2);
        let depth = 1;
        while (pos < len && depth > 0) {
          if (source.substring(pos, pos + 2) === "/*") {
            depth++;
            advance(2);
          } else if (source.substring(pos, pos + 2) === "*/") {
            depth--;
            advance(2);
          } else {
            advance();
          }
        }
        continue;
      }

      break;
    }
  }

  while (pos < len) {
    const char = peek();

    // Skip to next #[
    if (char !== "#") {
      // Handle comments at top level
      if (char === "/" && peek(1) === "/") {
        while (pos < len && peek() !== "\n") advance();
        continue;
      }

      if (char === "/" && peek(1) === "*") {
        advance(2);
        let depth = 1;
        while (pos < len && depth > 0) {
          if (source.substring(pos, pos + 2) === "/*") {
            depth++;
            advance(2);
          } else if (source.substring(pos, pos + 2) === "*/") {
            depth--;
            advance(2);
          } else {
            advance();
          }
        }
        continue;
      }

      // Handle inner attributes #![...]
      if (char === "#" && peek(1) === "!") {
        advance(2);
        let bracketDepth = 1;
        while (pos < len && bracketDepth > 0) {
          const c = peek();
          if (c === "[") bracketDepth++;
          if (c === "]") bracketDepth--;
          advance();
        }
        continue;
      }

      // Handle strings
      if (char === "r" && (peek(1) === '"' || peek(1) === "#")) {
        let p = pos + 1;
        let hashCount = 0;
        while (source[p] === "#") {
          hashCount++;
          p++;
        }
        if (source[p] === '"') {
          p++;
          const terminator = '"' + "#".repeat(hashCount);
          while (p < len) {
            if (source.substring(p, p + terminator.length) === terminator) {
              p += terminator.length;
              break;
            }
            p++;
          }
          advance(p - pos);
          continue;
        }
      }

      if (char === '"') {
        const end = matchString(pos + 1, '"', true);
        if (end > 0) {
          advance(end - pos);
          continue;
        }
      }

      advance();
      continue;
    }

    // Found #, check if it's an attribute or inner attribute
    if (peek(1) === "[") {
      const attrStartLine = line;
      const attrStart = pos;

      // Skip #[
      advance(2);

      // Find the matching ]
      let bracketDepth = 1;
      while (pos < len && bracketDepth > 0) {
        const c = peek();
        if (c === "[") bracketDepth++;
        if (c === "]") bracketDepth--;
        advance();
      }

      if (bracketDepth !== 0) break;

      const attrText = source.substring(attrStart + 2, pos - 1);

      // Check if this is cfg(test)
      if (!/\bcfg\s*\(\s*test\s*\)/.test(attrText)) {
        continue;
      }

      // This is a #[cfg(test)] attribute, find the item it applies to
      skipWhitespaceAndComments();

      // Skip additional attributes
      while (peek() === "#" && peek(1) === "[") {
        advance(2);
        let depth = 1;
        while (pos < len && depth > 0) {
          const c = peek();
          if (c === "[") depth++;
          if (c === "]") depth--;
          advance();
        }
        skipWhitespaceAndComments();
      }

      // Skip visibility
      if (source.substring(pos).match(/^pub\s*\(/)) {
        pos += 4;
        while (pos < len && peek() !== ")") advance();
        if (peek() === ")") advance();
        skipWhitespaceAndComments();
      } else if (source.substring(pos).match(/^pub\s/)) {
        advance(3);
        skipWhitespaceAndComments();
      }

      // Now determine item type and find its end
      let braceDepth = 0;
      let foundOpenBrace = false;
      let foundSemicolon = false;
      let itemEndLine = attrStartLine;

      // Scan for the item body
      while (pos < len) {
        const c = peek();

        if (c === "\n") {
          advance();
          continue;
        }

        // Skip strings
        if (c === "r" && (peek(1) === '"' || peek(1) === "#")) {
          let p = pos + 1;
          let hashCount = 0;
          while (source[p] === "#") {
            hashCount++;
            p++;
          }
          if (source[p] === '"') {
            p++;
            const terminator = '"' + "#".repeat(hashCount);
            while (p < len) {
              if (source.substring(p, p + terminator.length) === terminator) {
                p += terminator.length;
                break;
              }
              p++;
            }
            advance(p - pos);
            continue;
          }
        }

        if (c === '"') {
          const end = matchString(pos + 1, '"', true);
          if (end > 0) {
            advance(end - pos);
            continue;
          }
        }

        // Skip char literals (but not lifetimes like 'a)
        if (c === "'") {
          // Check if this is a char literal or lifetime
          let p = pos + 1;
          if (source[p] === "\\") {
            // Escape sequence like '\n', '\\', '\''
            p += 2;
            if (source[p] === "'") {
              advance(p + 1 - pos);
              continue;
            }
          } else if (p < len && source[p] !== "'" && source[p] !== "\\") {
            // Single char like 'a', '{', '}', etc. (any char except quote and backslash)
            p++;
            if (source[p] === "'") {
              advance(p + 1 - pos);
              continue;
            }
          }
          // Otherwise it's likely a lifetime, skip the quote
          advance();
          continue;
        }

        // Skip comments
        if (c === "/" && peek(1) === "/") {
          while (pos < len && peek() !== "\n") advance();
          continue;
        }

        if (c === "/" && peek(1) === "*") {
          advance(2);
          let commentDepth = 1;
          while (pos < len && commentDepth > 0) {
            if (source.substring(pos, pos + 2) === "/*") {
              commentDepth++;
              advance(2);
            } else if (source.substring(pos, pos + 2) === "*/") {
              commentDepth--;
              advance(2);
            } else {
              advance();
            }
          }
          continue;
        }

        // Found opening brace
        if (c === "{") {
          foundOpenBrace = true;
          braceDepth = 1;
          advance();
          break; // Break out of the scan loop, go to find matching }
        }

        // Statement ends with semicolon (for mod declarations, use statements, etc.)
        if (c === ";") {
          itemEndLine = line;
          foundSemicolon = true;
          advance();
          break;
        }

        advance();
      }

      if (foundOpenBrace) {
        // Now find matching closing brace
        let endFound = false;
        while (pos < len && braceDepth > 0) {
          const c = peek();

          // Skip strings
          if (c === "r" && (peek(1) === '"' || peek(1) === "#")) {
            let p = pos + 1;
            let hashCount = 0;
            while (source[p] === "#") {
              hashCount++;
              p++;
            }
            if (source[p] === '"') {
              p++;
              const terminator = '"' + "#".repeat(hashCount);
              while (p < len) {
                if (source.substring(p, p + terminator.length) === terminator) {
                  p += terminator.length;
                  break;
                }
                p++;
              }
              advance(p - pos);
              continue;
            }
          }

          if (c === '"') {
            const end = matchString(pos + 1, '"', true);
            if (end > 0) {
              advance(end - pos);
              continue;
            }
          }

          // Skip char literals (but not lifetimes like 'a)
          if (c === "'") {
            // Check if this is a char literal or lifetime
            let p = pos + 1;
            if (source[p] === "\\") {
              // Escape sequence like '\n', '\\', '\''
              p += 2;
              if (source[p] === "'") {
                advance(p + 1 - pos);
                continue;
              }
            } else if (p < len && source[p] !== "'" && source[p] !== "\\") {
              // Single char like 'a', '{', '}', etc. (any char except quote and backslash)
              p++;
              if (source[p] === "'") {
                advance(p + 1 - pos);
                continue;
              }
            }
            // Otherwise it's likely a lifetime, skip the quote
            advance();
            continue;
          }

          // Skip comments
          if (c === "/" && peek(1) === "/") {
            while (pos < len && peek() !== "\n") advance();
            continue;
          }

          if (c === "/" && peek(1) === "*") {
            advance(2);
            let commentDepth = 1;
            while (pos < len && commentDepth > 0) {
              if (source.substring(pos, pos + 2) === "/*") {
                commentDepth++;
                advance(2);
              } else if (source.substring(pos, pos + 2) === "*/") {
                commentDepth--;
                advance(2);
              } else {
                advance();
              }
            }
            continue;
          }

          if (c === "{") {
            braceDepth++;
            advance();
            continue;
          }

          if (c === "}") {
            braceDepth--;
            if (braceDepth === 0) {
              itemEndLine = line;
              endFound = true;
              advance();
              break;
            }
            advance();
            continue;
          }

          advance();
        }

        if (endFound) {
          ranges.push([attrStartLine, itemEndLine]);
        }
      } else if (foundSemicolon) {
        ranges.push([attrStartLine, itemEndLine]);
      }
    } else {
      // Not an attribute, just advance
      advance();
    }
  }

  return ranges;
}

/**
 * Parse LCOV format text and extract per-file line coverage.
 * Returns object: { "path/to/file.rs": { line1: count, line2: count, ... } }
 */
export function parseLcov(text) {
  const result = {};
  const lines = text.split("\n");
  let currentFile = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed.startsWith("SF:")) {
      // Source file
      let path = trimmed.substring(3).trim();
      // Normalize to repo-relative POSIX path
      path = path.replace(/\\/g, "/");
      if (path.startsWith("/")) {
        // Absolute path - make relative to root
        path = relative(root, path);
      }
      currentFile = path;
      if (!result[currentFile]) {
        result[currentFile] = {};
      }
    } else if (trimmed.startsWith("DA:") && currentFile) {
      // Line data: DA:lineNumber,count
      const match = trimmed.match(/^DA:(\d+),(\d+)/);
      if (match) {
        const lineNum = parseInt(match[1], 10);
        const count = parseInt(match[2], 10);
        result[currentFile][lineNum] = count;
      }
    } else if (trimmed === "end_of_record") {
      currentFile = null;
    }
  }

  return result;
}

/**
 * Check if a file path should be included (production Rust source).
 */
function isProductionRustFile(filePath) {
  const posixPath = filePath.replace(/\\/g, "/");

  // Exclude test files and search_perf
  if (/(^|\/)(tests\/|search_perf\.rs$)/.test(posixPath)) {
    return false;
  }

  // Include only workspace production paths
  if (
    posixPath.startsWith("apps/desktop/src-tauri/src/") ||
    (posixPath.startsWith("crates/") && posixPath.includes("/src/"))
  ) {
    return true;
  }

  return false;
}

async function main() {
  const output = resolve(root, ".local/coverage/rust");
  mkdirSync(output, { recursive: true });

  const env = environment("desktop");

  // Step 1: Run cargo llvm-cov for JSON summary
  console.log("Running cargo llvm-cov (JSON summary)...");
  const jsonResult = spawnSync(
    "cargo",
    [
      "llvm-cov",
      "--workspace",
      "--locked",
      "--ignore-filename-regex",
      "(^|/)(tests/|search_perf\\.rs$)",
      "--json",
      "--output-path",
      resolve(output, "coverage.json"),
    ],
    { cwd: root, env, stdio: "inherit" },
  );

  if (jsonResult.error) throw jsonResult.error;
  if (jsonResult.status !== 0) {
    process.exitCode = jsonResult.status ?? 1;
    return;
  }

  // Step 2: Run cargo llvm-cov for LCOV line data
  console.log("Running cargo llvm-cov (LCOV line data)...");
  const lcovResult = spawnSync(
    "cargo",
    [
      "llvm-cov",
      "report",
      "--lcov",
      "--ignore-filename-regex",
      "(^|/)(tests/|search_perf\\.rs$)",
      "--output-path",
      resolve(output, "coverage.lcov"),
    ],
    { cwd: root, env, stdio: "inherit" },
  );

  if (lcovResult.error) throw lcovResult.error;
  if (lcovResult.status !== 0) {
    process.exitCode = lcovResult.status ?? 1;
    return;
  }

  // Step 3: Parse LCOV data
  const lcovPath = resolve(output, "coverage.lcov");
  const lcovText = readFileSync(lcovPath, "utf8");
  const lcovData = parseLcov(lcovText);

  // Step 4: Collect production Rust files
  const productionFiles = new Set();
  for (const filePath of Object.keys(lcovData)) {
    if (isProductionRustFile(filePath)) {
      productionFiles.add(filePath);
    }
  }

  // Also scan workspace for production .rs files (in case LCOV missed some)
  const workspacePaths = ["apps/desktop/src-tauri/src", "crates"];

  for (const basePath of workspacePaths) {
    const fullPath = resolve(root, basePath);
    if (!existsSync(fullPath)) continue;

    // Use a simple recursive walk
    const walk = (dir) => {
      const entries = readdirSync(dir, {
        withFileTypes: true,
      });
      for (const entry of entries) {
        const entryPath = resolve(dir, entry.name);
        if (entry.isDirectory()) {
          walk(entryPath);
        } else if (entry.name.endsWith(".rs")) {
          const relPath = relative(root, entryPath).replace(/\\/g, "/");
          if (isProductionRustFile(relPath)) {
            productionFiles.add(relPath);
          }
        }
      }
    };
    walk(fullPath);
  }

  // Step 5: Process each file
  const filesOutput = {};
  const maskedRangesOutput = {};
  let totalCovered = 0;
  let totalCount = 0;

  for (const filePath of productionFiles) {
    const sourcePath = resolve(root, filePath);
    const sourceText = readFileSync(sourcePath, "utf8");
    const lineData = lcovData[filePath] || {};

    // Find masked ranges
    const ranges = cfgTestRanges(sourceText);
    maskedRangesOutput[filePath] = ranges;

    // Build filtered line coverage
    const filteredLines = {};
    let fileCovered = 0;
    let fileTotal = 0;

    for (const [lineNumStr, count] of Object.entries(lineData)) {
      const lineNum = parseInt(lineNumStr, 10);

      // Check if this line is in a masked range
      const inMaskedRange = ranges.some(
        ([start, end]) => lineNum >= start && lineNum <= end,
      );

      if (!inMaskedRange) {
        filteredLines[lineNum] = count;
        fileTotal++;
        if (count > 0) fileCovered++;
      }
    }

    filesOutput[filePath] = {
      covered: fileCovered,
      total: fileTotal,
      lines: filteredLines,
    };

    totalCovered += fileCovered;
    totalCount += fileTotal;
  }

  // Step 6: Read raw JSON summary
  const jsonPath = resolve(output, "coverage.json");
  const jsonText = readFileSync(jsonPath, "utf8");
  const jsonSummary = JSON.parse(jsonText);

  // Extract raw summary from the totals structure
  let rawCovered = 0;
  let rawTotal = 0;

  if (
    jsonSummary.data &&
    Array.isArray(jsonSummary.data) &&
    jsonSummary.data.length > 0
  ) {
    const firstData = jsonSummary.data[0];
    if (firstData.totals && firstData.totals.lines) {
      rawCovered = firstData.totals.lines.covered || 0;
      rawTotal = firstData.totals.lines.count || 0;
    }
  }

  const rawPercent =
    rawTotal > 0 ? Number(((rawCovered / rawTotal) * 100).toFixed(2)) : 0;
  const prodPercent =
    totalCount > 0 ? Number(((totalCovered / totalCount) * 100).toFixed(2)) : 0;

  // Step 7: Write policy JSON
  const policyOutput = {
    language: "rust",
    method: "lcov production lines; #[cfg(test)] item spans masked",
    generatedAt: new Date().toISOString(),
    files: filesOutput,
    maskedRanges: maskedRangesOutput,
    raw: {
      covered: rawCovered,
      total: rawTotal,
      percent: rawPercent,
    },
    totals: {
      covered: totalCovered,
      total: totalCount,
      percent: prodPercent,
    },
  };

  writeFileSync(
    resolve(output, "coverage-policy.json"),
    JSON.stringify(policyOutput, null, 2) + "\n",
    "utf8",
  );

  // Step 8: Print summary
  console.log(
    `\nRust production coverage: ${totalCovered}/${totalCount} lines (${prodPercent.toFixed(2)}%) | ` +
      `raw with inline tests: ${rawCovered}/${rawTotal} (${rawPercent.toFixed(2)}%)`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
