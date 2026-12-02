import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function render(files: Record<string, string>) {
  const directory = mkdtempSync(join(tmpdir(), "ci-dns-policy-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      writeFileSync(join(directory, name), text);
    }
    return spawnSync(
      "python3",
      [
        "-B",
        "-c",
        `import json, runpy, sys
from pathlib import Path
directory = Path(sys.argv[1])
render = runpy.run_path("scripts/network-policy.py")["render"]
rules, dns = render(1001, ["127.0.0.1", "::1", "203.0.113.5"], directory, directory / "resolv.conf")
print(json.dumps({"rules": rules, **dns}))`,
        directory,
      ],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "linux")("rootless CI DNS policy", () => {
  it("permits only UDP and TCP port 53 to the discovered resolved stub", () => {
    const result = render({
      "resolv.conf": "nameserver 127.0.0.53\nsearch members.example.com\n",
      "blocked-networks.txt": "203.0.113.0/24\n",
    });
    expect(result.status, result.stderr).toBe(0);
    const { rules, runnerDns } = JSON.parse(result.stdout);
    const accepts = rules
      .split("\n")
      .filter((line: string) => line.endsWith("53 accept"));
    expect(accepts).toEqual([
      " meta skuid 1001 ip daddr { 127.0.0.53 } udp dport 53 accept",
      " meta skuid 1001 ip daddr { 127.0.0.53 } tcp dport 53 accept",
    ]);
    expect(rules.indexOf(accepts[1])).toBeLessThan(
      rules.indexOf("ip daddr @blocked4 reject"),
    );
    for (const range of [
      "127.0.0.0/8",
      "10.0.0.0/8",
      "169.254.0.0/16",
      "203.0.113.0/24",
      "fc00::/7",
    ]) {
      expect(rules).toContain(range);
    }
    expect(rules).toContain("ip6 daddr @blocked6 reject");
    expect(rules).not.toContain("members.example.com");
    expect(runnerDns).toEqual(["1.1.1.1"]);
  });

  it("supports conventional IPv4 and IPv6 resolvers with a separate runner policy", () => {
    const result = render({
      "resolv.conf": "nameserver 9.9.9.10\nnameserver 2606:4700:4700::1111\n",
      "runner-dns.txt": "9.9.9.9\n2620:fe::fe\n9.9.9.9\n",
    });
    expect(result.status, result.stderr).toBe(0);
    const { rules, runnerDns } = JSON.parse(result.stdout);
    expect(rules).toContain("ip daddr { 9.9.9.10 } tcp dport 53 accept");
    expect(rules).toContain(
      "ip6 daddr { 2606:4700:4700::1111 } udp dport 53 accept",
    );
    expect(rules).not.toContain("127.0.0.53");
    expect(runnerDns).toEqual(["9.9.9.9", "2620:fe::fe"]);
  });

  it("requires operator approval for conventional private resolvers", () => {
    expect(render({ "resolv.conf": "nameserver 10.1.0.53\n" }).status).toBe(1);
    const approved = render({
      "resolv.conf": "nameserver 10.1.0.53\n",
      "host-dns.txt": "10.1.0.53\n",
    });
    expect(approved.status, approved.stderr).toBe(0);
    expect(JSON.parse(approved.stdout).rules).toContain(
      "{ 10.1.0.53 } udp dport 53 accept",
    );
  });

  it("rejects unsafe resolver exceptions and respects explicit CIDR blocks", () => {
    const stub = { "resolv.conf": "nameserver 127.0.0.53\n" };
    for (const resolver of [
      "127.0.0.1",
      "169.254.169.254",
      "fd00:ec2::254",
      "::ffff:169.254.169.254",
    ]) {
      const result = render({ ...stub, "host-dns.txt": resolver });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("Disallowed host DNS resolver");
    }
    expect(
      render({ ...stub, "blocked-networks.txt": "127.0.0.0/8" }).status,
    ).toBe(1);
    expect(render({ ...stub, "runner-dns.txt": "10.1.0.53" }).status).toBe(1);
  });
});

describe.skipIf(process.platform !== "linux")(
  "runtime registry preflight",
  () => {
    it("distinguishes a resolver failure from a rejected registry endpoint", () => {
      const script = `
      timeout() { shift; "$@"; }
      runuser() {
        shift 3
        case "$1" in
          getent) test "$DNS" = ok ;;
          curl) echo "curl-probe" >&2; printf '%s' "$HTTP" ;;
        esac
      }
      export -f timeout runuser
      bash scripts/check-registry.sh ghcr.io
    `;
      const run = (dns: string, http: string) =>
        spawnSync("bash", ["-c", script], {
          encoding: "utf8",
          env: { ...process.env, DNS: dns, HTTP: http },
        });
      const failedDns = run("blocked", "401");
      expect(failedDns.status).toBe(1);
      expect(failedDns.stderr).toContain("CI runtime DNS failed for ghcr.io");
      expect(failedDns.stderr).not.toContain("curl-probe");
      expect(run("ok", "401").status).toBe(0);
      expect(run("ok", "503").stderr).toContain("Unexpected HTTP 503");
    });

    it("checks registry access before pull and reuses an already downloaded image on retry", () => {
      const temp = mkdtempSync(join(tmpdir(), "ci-pull-retry-"));
      const image = `ghcr.io/example/node@sha256:${"a".repeat(64)}`;
      try {
        const script = `
        id() { echo 1001; }
        timeout() { shift; "$@"; }
        runuser() {
          shift 3
          case "$1" in
            getent) printf '%s\\n' dns ;;
            curl) printf 401 ;;
            docker)
              shift 3
              case "$1" in
                pull) echo pull; touch "$MARKER" ;;
                image)
                  test -f "$MARKER" || return 1
                  if [[ "$*" == *--format* ]]; then
                    case "$(uname -m)" in
                      x86_64) echo 'linux/amd64 1000:1000' ;;
                      aarch64) echo 'linux/arm64 1000:1000' ;;
                    esac
                  fi ;;
              esac ;;
          esac
        }
        export -f id timeout runuser
        bash scripts/pull-runtime-images.sh
      `;
        const run = () =>
          spawnSync("bash", ["-c", script], {
            input: `${image}\n${image}\n`,
            encoding: "utf8",
            env: { ...process.env, MARKER: join(temp, "cached") },
          });
        const first = run();
        expect(first.status, first.stderr).toBe(0);
        expect(first.stdout).toMatch(
          /registry HTTPS verified for ghcr\.io\npull\n$/,
        );
        const retry = run();
        expect(retry.status, retry.stderr).toBe(0);
        expect(retry.stdout).toBe("");
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    });
  },
);

describe.skipIf(process.platform !== "linux")(
  "network attestation diagnostics",
  () => {
    it.each([
      [
        "firewall",
        "nft.json",
        '{"nftables":[{"table":{"name":"self_hosted_ci"}},{"rule":{"chain":"output","expr":[{"accept":null}]}}]}',
      ],
      ["firewall", "blocked-networks.txt", "203.0.113.0/24"],
      ["routes", "ipv6.json", '[{"dst":"default","gateway":"fe80::1"}]'],
      [
        "addresses",
        "addresses.json",
        '[{"addr_info":[{"family":"inet","local":"192.0.2.1","prefixlen":24}]}]',
      ],
      ["dns", "resolv.conf", "nameserver 9.9.9.9\n"],
      ["dns", "runner-dns.txt", "9.9.9.9\n"],
      ["unreadable", "nft.json", null],
      ["legacy", "resolv.conf", "nameserver 9.9.9.9\n"],
      ["socket-replaced", "socket-identity", "8:42019:1766010000000100000"],
      ["socket-missing", "socket-identity", null],
      [
        "equivalent",
        "nft.json",
        '{"nftables":[{"metainfo":{"version":"NEW"}},{"table":{"name":"self_hosted_ci","handle":93}},{"rule":{"handle":22,"expr":[{"counter":{"bytes":1973,"packets":38}}],"chain":"output"}}]}',
      ],
      [
        "equivalent",
        "ipv4.json",
        '[{"dst":"default","gateway":"192.0.2.1","used":10},{"gateway":"192.0.2.1","dst":"default"}]',
      ],
      ["routes", "ipv4.json", '[{"dst":"default","gateway":"192.0.2.2"}]'],
    ])("reports %s after a change to %s", (input, file, content) => {
      const dir = mkdtempSync(join(tmpdir(), "ci-network-fingerprint-"));
      try {
        const scriptPath = join(dir, "check.sh");
        const state = join(dir, "runtime-verified.json");
        const failure = join(dir, "runtime-verification-failure.json");
        writeFileSync(
          join(dir, "runtime-lock.sh"),
          readFileSync("scripts/runtime-lock.sh", "utf8").replace(
            "[[ $EUID == 0 ]]",
            "true",
          ),
        );
        writeFileSync(
          scriptPath,
          readFileSync("scripts/check-network.sh", "utf8")
            .replaceAll("/etc/self-hosted-ci", dir)
            .replaceAll("/etc/resolv.conf", join(dir, "resolv.conf"))
            .replaceAll(
              "/run/systemd/resolve/resolv.conf",
              join(dir, "resolved.conf"),
            ),
        );
        for (const [name, data] of Object.entries({
          "nft.json":
            '{"nftables":[{"metainfo":{"version":"OLD"}},{"table":{"name":"self_hosted_ci","handle":1}},{"rule":{"chain":"output","handle":4,"expr":[{"counter":{"packets":1,"bytes":3}}]}}]}',
          "addresses.json": "[]",
          "ipv4.json": '[{"gateway":"192.0.2.1","dst":"default"}]',
          "ipv6.json": "[]",
          "resolv.conf": "nameserver 127.0.0.53\n",
          "network-dns.json": '{"runnerDns":["1.1.1.1"]}',
          "socket-identity": "8:42018:1766010000000000000",
        })) {
          writeFileSync(join(dir, name), data + "\n");
        }
        const run = (argument = "") =>
          spawnSync(
            "bash",
            [
              "-c",
              `
              nft() { cat "$FIXTURE/nft.json"; }
              id() { if [[ "$*" == "-u ci-runtime" ]]; then echo 9001; else command id "$@"; fi; }
              stat() { echo 0:644; }
              node() { cat "$FIXTURE/socket-identity"; }
              ip() {
                case "$2" in
                  address) cat "$FIXTURE/addresses.json" ;;
                  -4) cat "$FIXTURE/ipv4.json" ;;
                  -6) cat "$FIXTURE/ipv6.json" ;;
                esac
              }
              export -f nft ip id stat node
              bash "$1" "$2"
            `,
              "probe",
              scriptPath,
              argument,
            ],
            { encoding: "utf8", env: { ...process.env, FIXTURE: dir } },
          );

        const snapshot = run("--snapshot");
        expect(snapshot.status, snapshot.stderr).toBe(0);
        const attestation = {
          ...JSON.parse(snapshot.stdout),
          version: 3,
          bootId: readFileSync(
            "/proc/sys/kernel/random/boot_id",
            "utf8",
          ).trim(),
          dockerHost: "unix:///run/user/9001/docker.sock",
          socketIdentity: "8:42018:1766010000000000000",
          runnerDns: ["1.1.1.1"],
          enforcement: true,
          network: true,
          checkedAt: Math.floor(Date.now() / 1000),
          verifiedAt: Math.floor(Date.now() / 1000) - 50,
        };
        writeFileSync(state, JSON.stringify(attestation));
        expect(run("--verify-only").status).toBe(0);

        if (content === null) rmSync(join(dir, file));
        else writeFileSync(join(dir, file), content);
        if (input === "equivalent") {
          const check = run();
          expect(check.status, check.stderr).toBe(0);
          expect(JSON.parse(readFileSync(state, "utf8")).verifiedAt).toBe(
            attestation.verifiedAt,
          );
          return;
        }
        if (input === "legacy") {
          attestation.version = 2;
          writeFileSync(state, JSON.stringify(attestation));
        }
        const readOnly = run("--verify-only");
        expect(readOnly.status).toBe(1);
        expect(readOnly.stderr).toContain(
          input === "legacy"
            ? "VERIFICATION_SCHEMA_UNSUPPORTED"
            : input === "unreadable"
              ? "NETWORK_FINGERPRINT_FAILED"
              : input === "socket-replaced"
                ? "VERIFICATION_RECORD_INVALID"
                : input === "socket-missing"
                  ? "ROOTLESS_DOCKER_UNAVAILABLE"
                  : "NETWORK_FINGERPRINT_CHANGED",
        );
        expect(readFileSync(state, "utf8")).toBe(JSON.stringify(attestation));
        expect(() => readFileSync(failure, "utf8")).toThrow();

        expect(run().status).toBe(1);
        expect(() => readFileSync(state, "utf8")).toThrow();
        const recorded = readFileSync(failure, "utf8");
        expect(JSON.parse(recorded)).toEqual({
          invalidatedAt: expect.stringMatching(
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/,
          ),
          changedInputs:
            input === "unreadable" ||
            input === "legacy" ||
            input.startsWith("socket-")
              ? []
              : [input],
          unreadableInputs: input === "unreadable" ? ["firewall"] : [],
        });
        expect(run().status).toBe(1);
        expect(readFileSync(failure, "utf8")).toBe(recorded);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
