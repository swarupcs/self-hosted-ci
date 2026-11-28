import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it.skipIf(process.platform === "win32")(
  "selects inspection paths without attempting installation",
  () => {
    const temp = mkdtempSync(join(tmpdir(), "ci-bootstrap-"));
    try {
      const scripts = join(temp, "scripts");
      mkdirSync(scripts);
      copyFileSync("scripts/bootstrap.sh", join(scripts, "bootstrap.sh"));
      writeFileSync(
        join(scripts, "preflight.sh"),
        'printf "preflight %s\\n" "${1:-host}"\n',
      );
      const bootstrap = (...args: string[]) =>
        spawnSync("bash", [join(scripts, "bootstrap.sh"), ...args], {
          encoding: "utf8",
          cwd: temp,
          env: { PATH: process.env.PATH },
        });
      const inspect = bootstrap("--check-only");
      expect(inspect.status).toBe(0);
      expect(inspect.stdout).toBe("preflight host\npreflight --inventory\n");
      const dryRun = bootstrap("--dry-run", "--fresh-install");
      expect(dryRun.status).toBe(0);
      expect(dryRun.stdout).toContain("Install mode: fresh-install");
      const bad = bootstrap("--reuse-existing-runtime", "--fresh-install");
      expect(bad.status).toBe(2);
      expect(bad.stdout).toBe("");
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  },
);
