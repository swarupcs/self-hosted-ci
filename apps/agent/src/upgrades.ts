import {
  lstat,
  readFile,
  mkdir,
  writeFile,
  rename,
  unlink,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { verifyRelease } from "@self-hosted-ci/engine/security/releases";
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
      if (!location) throw new Error("Missing redirect");
      url = new URL(location, url).href;
      continue;
    }
    break;
  }
  if (!response?.ok || !response.body)
    throw new Error("Release download failed");
  const path = join(directory, release.document.id + ".tar.gz"),
    temporary = path + ".partial";
  const handle = await import("node:fs/promises").then((fs) =>
    fs.open(temporary, "wx", 0o600),
  );
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const chunk of response.body as any) {
      bytes += chunk.length;
      if (bytes > 100 * 1024 * 1024)
        throw new Error("Release artifact exceeds size limit");
      hash.update(chunk);
      await handle.write(chunk);
    }
    await handle.close();
    if (hash.digest("hex") !== release.document.sha256)
      throw new Error("Release checksum rejected");
    await rename(temporary, path);
    await writeFile(join(directory, "request.new"), JSON.stringify(release), {
      mode: 0o600,
    });
    await rename(
      join(directory, "request.new"),
      join(directory, "request.json"),
    );
  } catch (e) {
    await handle.close().catch(() => {});
    await unlink(temporary).catch(() => {});
    throw e;
  }
  return { id: release.document.id, version: release.document.version, bytes };
}
