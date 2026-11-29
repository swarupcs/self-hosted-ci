import { expect, it } from "vitest";
import { exactWorkflowDiff } from "../../apps/api/src/drift-review.js";

it("retains exact changed whitespace, blank lines and the missing newline marker", () => {
  expect(
    exactWorkflowDiff(
      ".github/workflows/ci.yml",
      "name: CI\n\nold:   x\nlast: true\n",
      "name: CI\n\nnew: x\nlast: true",
    ),
  ).toBe(
    "--- a/.github/workflows/ci.yml\n+++ b/.github/workflows/ci.yml\n@@ -3,2 +3,2 @@\n-old:   x\n-last: true\n+new: x\n+last: true\n\\ No newline at end of file\n",
  );
  expect(exactWorkflowDiff("ci.yml", "same\n", "same\n")).toBe("");
});
