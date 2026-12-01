import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

function publicIpv4(ip: string) {
  if (!isIPv4(ip)) return false;
  const [a, b, c] = ip.split(".").map(Number) as [
    number,
    number,
    number,
    number,
  ];
  return !(
    [0, 10, 127].includes(a) ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
    (a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

const ed25519 = z
  .string()
  .regex(/^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI[A-Za-z0-9+/]{43}$/);
export const sshReview = z.strictObject({
  workerId: z.uuid(),
  instanceId: z.number().int().positive(),
  address: z.string().refine(publicIpv4),
  hostKey: ed25519,
  publicKey: ed25519,
  identityFile: z
    .string()
    .regex(/^\/[a-zA-Z0-9_./-]+$/)
    .max(400),
});
export type SshReview = z.infer<typeof sshReview>;

export async function sshIdentityIsPrivate(path: string) {
  const key = await lstat(path).catch(() => undefined);
  return (
    !!key &&
    key.isFile() &&
    key.size > 0 &&
    key.size < 64 * 1024 &&
    (key.mode & 0o077) === 0 &&
    key.uid === process.getuid?.()
  );
}

export async function matchesEnrollmentKey(review: SshReview) {
  if (!(await sshIdentityIsPrivate(review.identityFile))) return false;
  try {
    const { stdout } = await promisify(execFile)(
      "/usr/bin/ssh-keygen",
      ["-y", "-P", "", "-f", review.identityFile],
      { timeout: 5000, maxBuffer: 8192 },
    );
    return (
      stdout.trim().split(/\s+/).slice(0, 2).join(" ") === review.publicKey
    );
  } catch {
    return false;
  }
}

export function pinnedSshArgs(review: SshReview, hostsFile: string) {
  return [
    "-F",
    "/dev/null",
    "-4",
    "-T",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    "-o",
    "UserKnownHostsFile=" + hostsFile,
    "-o",
    "HostKeyAlgorithms=ssh-ed25519",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "BatchMode=yes",
    "-o",
    "IdentitiesOnly=yes",
    "-o",
    "IdentityAgent=none",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "PasswordAuthentication=no",
    "-o",
    "KbdInteractiveAuthentication=no",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=2",
    "-i",
    review.identityFile,
    "root@" + review.address,
    "self-hosted-ci-enroll",
  ];
}

export async function submitSshEnrollment(
  review: SshReview,
  secret: string,
  signal?: AbortSignal,
) {
  if (!(await matchesEnrollmentKey(review))) return false;
  const directory = await mkdtemp(join(tmpdir(), "ci-enroll-ssh-"));
  try {
    const hostsFile = join(directory, "known_hosts");
    await writeFile(hostsFile, `${review.address} ${review.hostKey}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    return await new Promise<boolean>((resolve) => {
      const child = spawn("/usr/bin/ssh", pinnedSshArgs(review, hostsFile), {
        stdio: ["pipe", "ignore", "ignore"],
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(900_000)])
          : AbortSignal.timeout(900_000),
      });
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
      // No remote output is retained, and the token travels only over stdin.
      child.stdin?.on("error", () => {});
      child.stdin?.end(secret + "\n");
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
