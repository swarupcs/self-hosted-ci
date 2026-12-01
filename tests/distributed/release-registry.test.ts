import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { publishRegistryArchive } from "../../apps/api/src/release-registry.js";

const digest = (bytes: Buffer) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
const config = {
  origin: "https://registry.example.test",
  namespace: "ci/releases",
  authorization: "Basic fixture",
};
const source = "a".repeat(40);

it("uploads verified data and a deterministic manifest into the repository's private namespace", async () => {
  const archive = Buffer.from("verified archive fixture");
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, Buffer>();
  const transport = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      expect(url.origin).toBe(config.origin);
      expect(url.pathname).toMatch(/^\/v2\/ci\/releases\/repo-42\//);
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        config.authorization,
      );
      expect(init?.redirect).toBe("error");
      const body = init?.body as Buffer;
      const key = url.pathname.split("/").at(-1)!;
      if (init?.method === "HEAD") {
        const stored = (
          url.pathname.includes("/manifests/") ? manifests : blobs
        ).has(key);
        return new Response(null, {
          status: stored ? 200 : 404,
          headers: stored ? { "Docker-Content-Digest": key } : {},
        });
      }
      if (init?.method === "POST")
        return new Response(null, {
          status: 202,
          headers: {
            Location:
              "/v2/ci/releases/repo-42/blobs/uploads/session_1?_state=fixture",
          },
        });
      if (url.pathname.includes("/manifests/")) {
        expect(digest(body)).toBe(key);
        manifests.set(key, body);
        return new Response(null, {
          status: 201,
          headers: { "Docker-Content-Digest": key },
        });
      }
      const blob = url.searchParams.get("digest")!;
      expect(blob).toBe(digest(body));
      expect(url.searchParams.get("_state")).toBe("fixture");
      blobs.set(blob, body);
      return new Response(null, {
        status: 201,
        headers: { "Docker-Content-Digest": blob },
      });
    },
  );
  const first = await publishRegistryArchive(
    config,
    "42",
    source,
    archive,
    digest(archive),
    transport,
  );
  expect(first.reference).toBe(
    `registry.example.test/ci/releases/repo-42@${first.digest}`,
  );
  expect(blobs.get(digest(archive))).toEqual(archive);
  expect(JSON.parse(manifests.get(first.digest)!.toString())).toMatchObject({
    artifactType: "application/vnd.self-hosted-ci.release.v1",
    layers: [{ digest: digest(archive), mediaType: "application/zip" }],
    annotations: { "org.opencontainers.image.revision": source },
  });
  const writes = transport.mock.calls.filter(
    ([, init]) => init?.method === "PUT",
  ).length;
  expect(writes).toBe(3);
  expect(
    await publishRegistryArchive(
      config,
      "42",
      source,
      archive,
      digest(archive),
      transport,
    ),
  ).toEqual(first);
  expect(
    transport.mock.calls.filter(([, init]) => init?.method === "PUT"),
  ).toHaveLength(writes);
});

it("rejects credential-bearing requests to upload locations outside the configured repository", async () => {
  const archive = Buffer.from("verified archive fixture");
  const transport = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(null, {
            status: 202,
            headers: { Location: "https://other.example.test/upload" },
          })
        : new Response(null, { status: 404 }),
  );
  await expect(
    publishRegistryArchive(
      config,
      "42",
      source,
      archive,
      digest(archive),
      transport,
    ),
  ).rejects.toThrow("unsupported upload location");
  expect(
    transport.mock.calls.some(([url]) =>
      String(url).startsWith("https://other"),
    ),
  ).toBe(false);
  await expect(
    publishRegistryArchive(
      config,
      "42",
      source,
      archive,
      digest(Buffer.from("different")),
      transport,
    ),
  ).rejects.toThrow("verified repository and digest");
});
