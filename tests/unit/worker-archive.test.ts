import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// The worker installer uses Linux filesystem semantics, including symlink creation.
const supported =
  process.platform === "linux" &&
  spawnSync("python3", ["--version"]).status === 0;
describe.skipIf(!supported)("native archive extraction", () => {
  function extract(type: string, name: string, target = "") {
    const temp = mkdtempSync(join(tmpdir(), "worker-archive-"));
    try {
      const archive = join(temp, "archive.tar.gz");
      const output = join(temp, "stage");
      mkdirSync(output);
      const make = spawnSync("python3", [
        "-c",
        `import io, sys, tarfile
file, name, kind, target = sys.argv[1:]
with tarfile.open(file, 'w:gz') as archive:
    valid = tarfile.TarInfo('dist/cli.js')
    valid.size = 2
    archive.addfile(valid, io.BytesIO(b'ok'))
    item = tarfile.TarInfo(name)
    item.type = kind.encode()
    item.linkname = target
    archive.addfile(item)
`,
        archive,
        name,
        type,
        target,
      ]);
      expect(make.status, make.stderr.toString()).toBe(0);
      const result = spawnSync("python3", [
        "scripts/extract-worker-release.py",
        archive,
        output,
      ]);
      if (!result.status && name.startsWith("node_modules/"))
        expect(readFileSync(join(output, name), "utf8")).toBe("ok");
      return result;
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  it("allows a relative dependency symlink inside the package", () => {
    const result = extract("2", "node_modules/dependency", "../dist/cli.js");
    expect(result.status, result.stderr.toString()).toBe(0);
  });

  it.each([
    ["0", "../escape", ""],
    ["0", "/absolute", ""],
    ["1", "node_modules/dependency", "dist/cli.js"],
    ["2", "node_modules/dependency", "/etc/passwd"],
    ["2", "node_modules/dependency", "../../escape"],
    ["2", "scripts/link", "../dist/cli.js"],
  ])("rejects unsafe member %s %s", (type, name, target) => {
    expect(extract(type, name, target).status).toBe(1);
  });
});
