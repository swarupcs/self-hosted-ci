import { z } from "zod";
import {
  redactLogAssignments,
  sanitizeLog,
  stripLogControls,
} from "./failure-evidence.js";

export const archiveSearchBytes = 8 * 1024 * 1024;
const scanLines = 100_000;
const matchLimit = 50;
const maxLine = 2048;

export const archiveSearchOptions = {
  query: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .refine(
      (query) => stripLogControls(query) === query && !query.includes("\n"),
    ),
  afterLine: z.number().int().min(0).max(scanLines).default(0),
};

export function searchSanitizedArchive(
  raw: { text: string; capped: boolean },
  query: string,
  afterLine: number,
) {
  const needle = query.toLowerCase();
  const matches: { line: number; text: string }[] = [];
  const prefix = raw.capped
    ? raw.text.slice(0, raw.text.lastIndexOf("\n") + 1)
    : raw.text;
  const normalized = stripLogControls(prefix);
  const text = redactLogAssignments(normalized);
  const end = text.length;
  let cursor = 0;
  let originalCursor = 0;
  let lines = 0;
  let privateKeyDepth = 0;
  let nextAfterLine: number | null = null;

  while (cursor < end && lines < scanLines) {
    const newline = text.indexOf("\n", cursor);
    const boundary = newline < 0 ? end : Math.min(end, newline);
    const line = text.slice(cursor, boundary);
    cursor = boundary + 1;
    const originalNewline = normalized.indexOf("\n", originalCursor);
    const originalBoundary =
      originalNewline < 0 ? normalized.length : originalNewline;
    const originalLine = normalized.slice(originalCursor, originalBoundary);
    originalCursor = originalBoundary + 1;
    lines++;

    // Track complete delimiters even in oversized or skipped lines.
    const insideKey = privateKeyDepth > 0;
    let keyMarker = false;
    for (const marker of originalLine.matchAll(
      /-----(BEGIN|END) [^-]*PRIVATE KEY-----/gi,
    )) {
      keyMarker = true;
      privateKeyDepth =
        marker[1]?.toUpperCase() === "BEGIN"
          ? privateKeyDepth + 1
          : Math.max(0, privateKeyDepth - 1);
    }
    if (
      insideKey ||
      keyMarker ||
      originalLine.length > maxLine ||
      lines <= afterLine ||
      !line
    )
      continue;
    const masked = sanitizeLog(line);
    if (!masked.toLowerCase().includes(needle)) continue;
    if (matches.length === matchLimit) {
      nextAfterLine = matches.at(-1)!.line;
      break;
    }
    matches.push({ line: lines, text: masked });
  }

  return {
    matches,
    nextAfterLine,
    capped: raw.capped || (lines === scanLines && cursor < end),
  };
}
