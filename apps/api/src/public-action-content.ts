import {
  readActionContent,
  type PublicActionTarget,
} from "./workflow-actions.js";

const responseLimit = 400 * 1024;
const maximumRequests = 8;
const slug = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/;
const pathSegment = /^[a-zA-Z0-9_.-]+$/;

/** Read public metadata anonymously without forwarding credentials or following redirects. */
export function publicActionReader(transport = fetch) {
  let requests = 0;
  let deadline: AbortSignal | undefined;
  return async ({ owner, repo, path, ref }: PublicActionTarget) => {
    const segments = path.split("/");
    if (
      !slug.test(owner) ||
      !slug.test(repo) ||
      !/^[a-f0-9]{40}$/i.test(ref) ||
      path.length > 280 ||
      !segments.every(
        (part) => pathSegment.test(part) && part !== "." && part !== "..",
      ) ||
      !/^action\.ya?ml$/.test(segments.at(-1) ?? "") ||
      requests >= maximumRequests
    )
      throw new Error("Public action lookup is outside the inspection limits");

    return readActionContent(async () => {
      requests++;
      deadline ??= AbortSignal.timeout(8000);
      const url = new URL("https://api.github.com");
      url.pathname = ["/repos", owner, repo, "contents", ...segments].join("/");
      url.searchParams.set("ref", ref);
      const response = await transport(url.href, {
        method: "GET",
        redirect: "error",
        credentials: "omit",
        headers: {
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "self-hosted-ci-public-action-review",
        },
        signal: AbortSignal.any([deadline, AbortSignal.timeout(3000)]),
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw Object.assign(new Error("Public action metadata unavailable"), {
          status: response.status,
        });
      }
      const reader = response.body.getReader();
      const chunks: Buffer[] = [];
      let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > responseLimit)
            throw new Error(
              "Public action metadata exceeded the response limit",
            );
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel();
      }
      return {
        data: JSON.parse(
          Buffer.concat(chunks, bytes).toString("utf8"),
        ) as unknown,
      };
    });
  };
}
