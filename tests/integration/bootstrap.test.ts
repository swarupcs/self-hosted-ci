import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

it.skipIf(process.platform === "win32")(
  "installs only planned new prerequisites and rejects changes to existing packages",
  () => {
    const script = String.raw`
      command() {
        if [[ "$1" == -v && "$2" == jq ]]; then return 1; fi
        if [[ "$1" == -v ]]; then return 0; fi
        builtin command "$@"
      }
      apt-get() {
        if [[ "$1" == --simulate ]]; then
          printf '%s\n' "$PLAN"
        else
          printf 'apply:%s\n' "$*"
        fi
      }
      export -f command apt-get
      bash scripts/install-reuse-dependencies.sh
    `;
    const run = (plan: string) =>
      spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, PLAN: plan },
      });
    const allowed = run(
      "Inst jq (1.7.1 Ubuntu)\nInst libjq1 (1.7.1 Ubuntu)\nConf jq (1.7.1 Ubuntu)",
    );
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toContain(
      "apply:-y install --no-install-recommends --no-remove --no-upgrade jq=1.7.1 libjq1=1.7.1",
    );
    for (const plan of [
      "Inst jq [1.7] (1.7.1 Ubuntu)",
      "Remv docker-ce [29.0]",
      "Inst containerd.io (2.0 Ubuntu)",
      "Conf docker-ce (29.0 Ubuntu)",
    ]) {
      const rejected = run(plan);
      expect(rejected.status).toBe(1);
      expect(rejected.stdout).not.toContain("apply:");
    }
  },
);

it.skipIf(process.platform === "win32")(
  "executes acceptance predicates through check and reports a failed query or identity switch",
  () => {
    const temp = mkdtempSync(join(tmpdir(), "ci-acceptance-"));
    try {
      const source = readFileSync("scripts/acceptance-test.sh", "utf8");
      const helpers = source.slice(
        source.indexOf("failed=0"),
        source.indexOf("check 'Ubuntu"),
      );
      writeFileSync(join(temp, "db"), "");
      const run = (fail: string) =>
        spawnSync(
          "bash",
          [
            "-c",
            helpers +
              String.raw`
              db="$PWD/db"
              id() { return 0; }
              runuser() { [[ "$FAIL" != identity ]]; }
              sqlite3() {
                if [[ "$*" == *quick_check* ]]; then echo ok; return; fi
                [[ "$FAIL" != database ]]
              }
              check 'key probe' denied ci-runtime
              check 'database probe' sqlite_check
              exit "$failed"
          `,
          ],
          { cwd: temp, encoding: "utf8", env: { ...process.env, FAIL: fail } },
        );
      expect(run("").stdout).toBe("PASS key probe\nPASS database probe\n");
      expect(run("identity")).toMatchObject({
        status: 1,
        stdout: "FAIL key probe\nPASS database probe\n",
      });
      expect(run("database")).toMatchObject({
        status: 1,
        stdout: "PASS key probe\nFAIL database probe\n",
      });
    } finally {
      rmSync(temp, { force: true, recursive: true });
    }
  },
);
