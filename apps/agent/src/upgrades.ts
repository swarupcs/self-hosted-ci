import {
  lstat,
  open,
  readFile,
  mkdir,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import {
  maxWorkerArtifactBytes,
  verifyRelease,
} from "@self-hosted-ci/engine/security/releases";
import { architecture } from "@self-hosted-ci/engine/hardware/hardware.service";
import { join } from "node:path";
export async function prepareUpgrade(
  raw: unknown,
  directory = "/var/lib/self-hosted-ci-agent/upgrades",
  trustFile = "/etc/self-hosted-ci/agent-release.pub",
) {
  const st = await lstat(trustFile);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    (process.platform === "linux" && (st.uid !== 0 || (st.mode & 0o022) !== 0))
  )
    throw new Error("Root-owned release signing trust is required");
  const release = verifyRelease(
    raw,
    await readFile(trustFile, "utf8"),
    architecture(),
  );
  await mkdir(directory, { recursive: true, mode: 0o700 });
  let url = release.document.artifactUrl,
    response: Response | undefined;
  for (let redirects = 0; redirects < 5; redirects++) {
    const u = new URL(url);
    if (
      u.protocol !== "https:" ||
      u.username ||
      u.password ||
      u.port ||
      ![
        "github.com",
        "release-assets.githubusercontent.com",
        "objects.githubusercontent.com",
      ].includes(u.hostname)
    )
      throw new Error("Release redirect rejected");
    response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(60000),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw new Error("Missing redirect");
      url = new URL(location, url).href;
      continue;
    }
    break;
  }
  if (!response?.ok || !response.body) {
    await response?.body?.cancel();
    throw new Error("Release download failed");
  }
  const path = join(directory, release.document.id + ".tar.gz");
  const temporary = path + "." + randomUUID() + ".partial";
  const temporaryRequest = join(directory, randomUUID() + ".request");
  const handle = await open(temporary, "wx", 0o600);
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for (;;) {
      const { done, value: chunk } = await reader.read();
      if (done) break;
      bytes += chunk.length;
      if (bytes > (release.document.artifactBytes ?? maxWorkerArtifactBytes))
        throw new Error("Release artifact exceeds size limit");
      hash.update(chunk);
      await handle.writeFile(chunk);
    }
    await handle.close();
    if (
      release.document.artifactBytes !== undefined &&
      bytes !== release.document.artifactBytes
    )
      throw new Error("Release artifact size rejected");
    if (hash.digest("hex") !== release.document.sha256)
      throw new Error("Release checksum rejected");
    await rename(temporary, path);
    await writeFile(temporaryRequest, JSON.stringify(release), {
      mode: 0o600,
      flag: "wx",
    });
    await rename(temporaryRequest, join(directory, "request.json"));
  } catch (e) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    await unlink(temporaryRequest).catch(() => {});
    throw e;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return { id: release.document.id, version: release.document.version, bytes };
}
