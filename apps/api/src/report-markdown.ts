import { sanitizeLog } from "./failure-evidence.js";

/** Keep workflow-supplied text inert in common Markdown renderers. */
export function markdownText(value: string) {
  return sanitizeLog(value)
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
      " ",
    )
    .replace(
      /[^\p{L}\p{N} _-]/gu,
      (character) => `&#${character.codePointAt(0)};`,
    );
}
