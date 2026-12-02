import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  probeRuntimeBoundary,
  probeTcp,
  verifyLocalTcp,
} from "../../scripts/runtime-network-probe.mjs";

it("can establish a TCP connection on its own loopback interface", async () => {
  expect(await verifyLocalTcp()).toBe(true);
});

it("distinguishes target denial from an interrupted or broken probe", async () => {
  for (const [event, code, expected] of [
    ["connect", undefined, "reachable"],
    ["error", "ECONNREFUSED", "denied"],
    ["error", "ENETUNREACH", "denied"],
    ["error", "EMFILE", "inconclusive"],
    ["error", "ECONNRESET", "inconclusive"],
    ["close", undefined, "inconclusive"],
  ]) {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const result = probeTcp("127.0.0.1", 80, () => socket);
    socket.emit(event!, { code });
    expect(await result).toMatchObject({ status: expected });
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  }
  expect(
    await probeTcp("127.0.0.1", 80, () => {
      throw Object.assign(new Error(), { code: "EIO" });
    }),
  ).toEqual({ status: "inconclusive", code: "EIO" });
  vi.useFakeTimers();
  try {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    const result = probeTcp("127.0.0.1", 80, () => socket);
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toEqual({ status: "denied", code: "ETIMEDOUT" });
    expect(socket.destroy).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("checks the controlled gateway port and the fixed IPv4 and IPv6 targets", async () => {
  const probe = vi.fn(async () => ({ status: "denied", code: "ECONNREFUSED" }));
  const results = await probeRuntimeBoundary(42017, probe);
  expect(results).toHaveLength(9);
  expect(probe).toHaveBeenCalledWith("10.0.2.2", 42017);
  expect(probe).toHaveBeenCalledWith("169.254.169.254", 80);
  expect(probe).toHaveBeenCalledWith("fd00:ec2::254", 80);
  await expect(probeRuntimeBoundary(65536, probe)).rejects.toThrow(
    "Invalid host control listener port",
  );
});

it.skipIf(process.platform !== "linux")(
  "writes attestation only after explicit Docker probe evidence and a surviving host control",
  () => {
    const root = mkdtempSync(join(tmpdir(), "ci-runtime-probe-"));
    const scripts = join(root, "scripts");
    mkdirSync(scripts);
    const state = join(root, "runtime-verified.json");
    writeFileSync(
      join(scripts, "verify-runtime.sh"),
      readFileSync("scripts/verify-runtime.sh", "utf8")
        .replace("[[ $EUID == 0 ]] || exit 1", "true")
        .replace("config=/etc/self-hosted-ci", 'config="$FIXTURE"'),
    );
    writeFileSync(
      join(scripts, "runtime-lock.sh"),
      'runtime_lock() { :; }; runtime_atomic_write() { cat > "$1"; }\n',
    );
    writeFileSync(join(scripts, "setup-security.sh"), "true\n");
    writeFileSync(join(scripts, "check-registry.sh"), "true\n");
    writeFileSync(
      join(scripts, "check-network.sh"),
      'echo "{\\"networkInputs\\":{\\"firewall\\":\\"fixture\\"}}"\n',
    );
    writeFileSync(
      join(scripts, "runtime-network-probe.mjs"),
      readFileSync("scripts/runtime-network-probe.mjs"),
    );
    writeFileSync(join(root, "applied-firewall.sha256"), "fixture\n");
    try {
      for (const mode of [
        "exec-failed",
        "missing-proof",
        "lost-host-control",
        "socket-changed",
        "verified",
      ]) {
        writeFileSync(state, "stale proof\n");
        rmSync(join(root, "host-contact"), { force: true });
        rmSync(join(root, "socket-contact"), { force: true });
        const result = spawnSync(
          "bash",
          [
            "-c",
            `
        id() { echo 9187; }
        systemctl() { :; }
        jq() {
          if [[ "$1" == -er ]]; then echo fixture
          elif [[ "$1" == -ce ]]; then echo '["9.9.9.9"]'; fi
        }
        node() {
          if [[ "$1" == *runtime-socket-identity.mjs ]]; then
            if [[ "$MODE" == socket-changed && -f "$FIXTURE/socket-contact" ]]; then
              echo '8:42019:1766010000000100000'
            else
              touch "$FIXTURE/socket-contact"
              echo '8:42018:1766010000000000000'
            fi
          else printf 'fixture\\0'; fi
        }
        python3() {
          cat >/dev/null
          if [[ $# == 2 ]]; then printf '42017' > "$2"
          else printf '{"socketIdentity":"%s"}\\n' "$SOCKET_IDENTITY"; fi
        }
        curl() {
          if [[ "$MODE" == lost-host-control && -f "$FIXTURE/host-contact" ]]; then return 7; fi
          touch "$FIXTURE/host-contact"
        }
        timeout() {
          shift 8
          case "$*" in
            info*|image*) echo '{}' ;;
            *cat*memory.swap.max) echo 0 ;;
            *cat*memory.max) echo 268435456 ;;
            *cat*pids.max) echo 64 ;;
            'exec -i '*node*--input-type=module*)
              cat >/dev/null
              if [[ "$MODE" == exec-failed ]]; then return 125; fi
              if [[ "$MODE" != missing-proof ]]; then echo RUNTIME_NETWORK_BOUNDARY_VERIFIED; fi ;;
          esac
        }
        export -f id systemctl jq node python3 curl timeout
        exec bash scripts/verify-runtime.sh
      `,
          ],
          {
            cwd: root,
            env: {
              ...process.env,
              FIXTURE: root,
              MODE: mode,
              PROBE_IMAGE: "ghcr.io/example/node@sha256:" + "e".repeat(64),
            },
            encoding: "utf8",
            timeout: 7000,
          },
        );
        const passed = mode === "verified";
        expect(result.status, result.stderr).toBe(passed ? 0 : 1);
        expect(existsSync(state)).toBe(passed);
        if (passed)
          expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({
            socketIdentity: "8:42018:1766010000000000000",
          });
        else
          expect(result.stderr).toMatch(
            /could not be verified|stopped responding|socket changed during verification/,
          );
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
);
