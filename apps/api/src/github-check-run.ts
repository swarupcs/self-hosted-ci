import { z } from "zod";

const checkId = z.string().regex(/^[1-9][0-9]{0,17}$/);
export const optionalCheckRunClaim = z
  .unknown()
  .transform(
    (value) =>
      checkId.safeParse(
        typeof value === "number" && Number.isSafeInteger(value)
          ? String(value)
          : value,
      ).data,
  );

/** Extract the GitHub check ID from workflow-job inventory. */
export function workflowJobCheckRunId(url: string | undefined) {
  return /^https:\/\/api\.github\.com\/repos\/[a-z0-9-]+\/[a-z0-9_.-]+\/check-runs\/([1-9][0-9]{0,17})$/i.exec(
    url ?? "",
  )?.[1];
}
