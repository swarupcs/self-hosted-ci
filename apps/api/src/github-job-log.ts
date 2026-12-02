import { signedLocation } from "./actions.js";
import { HttpError } from "./errors.js";
import { evidenceLimit } from "./failure-evidence.js";
import type { GitHubSync } from "./github.js";

export async function readGitHubJobLog(
  sync: GitHubSync,
  params: Record<string, unknown>,
  transport = fetch,
  maximumBytes = evidenceLimit,
) {
  const url = new URL(
    await signedLocation(
      sync,
      "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
      params,
    ),
  );
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    ![
      ".actions.githubusercontent.com",
      ".blob.core.windows.net",
      ".githubusercontent.com",
    ].some((suffix) => url.hostname.endsWith(suffix))
  )
    throw new HttpError(502, "GitHub returned an unsupported log location");

  const response = await transport(url, {
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok || !response.body)
    throw new HttpError(502, "GitHub job logs are unavailable");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    while (size < maximumBytes) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += decoder.decode(chunk.value.subarray(0, maximumBytes - size), {
        stream: true,
      });
      size += chunk.value.length;
    }
    return { text: text + decoder.decode(), capped: size >= maximumBytes };
  } finally {
    await reader.cancel().catch(() => {});
  }
}
