import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ci-recovery-"));
  const path = (file: string) => join(dir, file);
  mkdirSync(path("scripts"));
  const status = () =>
    JSON.parse(readFileSync(path("runtime-recovery.json"), "utf8"));
  const log = () => readFileSync(path("operations"), "utf8").trim().split("\n");
  writeFileSync(path("operations"), "");
  writeFileSync(
    path("scripts/network-recovery.sh"),
    readFileSync("scripts/network-recovery.sh", "utf8").replace(
      "config=/etc/self-hosted-ci",
      'config="$FIXTURE"',
    ),
  );
  writeFileSync(
    path("scripts/runtime-lock.sh"),
    readFileSync("scripts/runtime-lock.sh", "utf8").replace(
      "[[ $EUID == 0 ]]",
      "true",
    ),
  );
  writeFileSync(
    path("scripts/check-network.sh"),
    'test -f "$FIXTURE/runtime-verified.json"\n',
  );
  writeFileSync(
    path("scripts/setup-security.sh"),
    'echo policy >> "$FIXTURE/operations"\n',
  );
  writeFileSync(
    path("scripts/verify-runtime.sh"),
    'echo probe >> "$FIXTURE/operations"\n[[ "$PROBE" == good ]] && touch "$FIXTURE/runtime-verified.json"\n',
  );
  const run = (epoch: number, probe = "good", arg = "", online = "yes") =>
    spawnSync(
      "bash",
      [
        "-c",
        `
      systemctl() { [[ "$ONLINE" == yes ]]; }
      id() { echo 9001; }
      stat() { echo 0:644; }
      date() { echo "$EPOCH"; }
      node() { echo personal-ci; }
      nft() {
        if [[ "$1" == list ]]; then
          test -e "$FIXTURE/quarantine"
        else
          local transaction
          transaction=$(cat)
          if [[ "$transaction" == *'meta skuid 9001 drop'* ]]; then
            touch "$FIXTURE/quarantine"
            echo fenced >> "$FIXTURE/operations"
          elif [[ "$transaction" == 'delete table inet self_hosted_ci_quarantine' ]]; then
            rm "$FIXTURE/quarantine"
            echo unfenced >> "$FIXTURE/operations"
          else
            return 1
          fi
        fi
      }
      timeout() {
        if [[ "$*" != *'runuser -u ci-runtime -- docker --host unix:///run/user/9001/docker.sock'* ]]; then return 1; fi
        case "$9" in
          info) echo '["name=rootless"]' ;;
          ps)
            if [[ ! -f "$FIXTURE/stopped" ]]; then
              echo '156765153346 personal-ci-1-personal-ci-amd64-abcdef123456'
            fi ;;
          stop)
            test -f "$FIXTURE/quarantine" || return
            [[ "$*" == *156765153346* ]] || return
            touch "$FIXTURE/stopped"
            echo stopped >> "$FIXTURE/operations" ;;
          *) return 1 ;;
        esac
      }
      export -f systemctl id stat date node nft timeout
      bash scripts/network-recovery.sh "$1"
    `,
        "fixture",
        arg,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          FIXTURE: dir,
          EPOCH: String(epoch),
          PROBE: probe,
          ONLINE: online,
        },
      },
    );
  return {
    path,
    run,
    status,
    log,
    cleanup: () => rmSync(dir, { force: true, recursive: true }),
  };
}

it.skipIf(process.platform !== "linux")(
  "contains only owned runners and restores admission once probes pass",
  () => {
    const test = fixture();
    try {
      expect(test.run(1000, "good", "", "no").status).toBe(0);
      expect(test.log()).toEqual([""]);
      const result = test.run(1000);
      expect(result.status, result.stderr).toBe(0);
      expect(test.log()).toEqual([
        "fenced",
        "stopped",
        "policy",
        "unfenced",
        "probe",
      ]);
      expect(test.status()).toMatchObject({
        phase: "recovered",
        code: "VERIFIED",
        attempt: 1,
      });
      expect(test.run(1030).status).toBe(0);
      expect(test.log()).toHaveLength(5);
      expect(() => readFileSync(test.path("quarantine"))).toThrow();
    } finally {
      test.cleanup();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "keeps failed recovery fenced and bounded until a root operator retries",
  () => {
    const test = fixture();
    try {
      expect(test.run(1000, "bad").status).toBe(1);
      expect(test.status()).toMatchObject({
        phase: "backoff",
        attempt: 1,
        nextAttemptAt: 1030,
      });
      const previous = test.log();
      expect(test.run(1029, "bad").status).toBe(0);
      expect(test.log()).toEqual(previous);
      for (const epoch of [1030, 1090, 1210, 1450]) {
        expect(test.run(epoch, "bad").status).toBe(1);
      }
      expect(test.status()).toMatchObject({
        phase: "exhausted",
        attempt: 5,
        nextAttemptAt: null,
      });
      expect(readFileSync(test.path("quarantine"), "utf8")).toBe("");
      expect(() => readFileSync(test.path("runtime-verified.json"))).toThrow();
      expect(test.run(2000, "good").status).toBe(0);
      expect(test.status().phase).toBe("exhausted");
      expect(test.run(2000, "good", "--retry").status).toBe(0);
      expect(test.status()).toMatchObject({ phase: "recovered", attempt: 1 });
    } finally {
      test.cleanup();
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "leaves egress fenced after a policy setup failure",
  () => {
    const test = fixture();
    try {
      writeFileSync(test.path("scripts/setup-security.sh"), "exit 1\n");
      expect(test.run(1000).status).toBe(1);
      expect(test.status()).toMatchObject({
        phase: "backoff",
        code: "SECURITY_POLICY_FAILED",
      });
      expect(test.log()).toEqual(["fenced", "stopped", "fenced"]);
      expect(() => readFileSync(test.path("runtime-verified.json"))).toThrow();
    } finally {
      test.cleanup();
    }
  },
);
