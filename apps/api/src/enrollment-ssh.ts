import { execFile, spawn } from "node:child_process";
import { lstat, mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import { hostCertificateAlgorithm } from "./ssh-host-certificate.js";

export function publicIpv4(ip: string) {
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
const identity = {
  workerId: z.uuid(),
  publicKey: ed25519,
  identityFile: z
    .string()
    .regex(/^\/[a-zA-Z0-9_./-]+$/)
    .max(400),
};
const instanceId = z.number().int().positive();
const address = z.string().refine(publicIpv4);
export const sshReview = z.strictObject({
  ...identity,
  instanceId,
  address,
  hostKey: ed25519,
});
export type SshReview = z.infer<typeof sshReview>;
const certificateReview = z
  .strictObject({
    ...identity,
    instanceId: instanceId.optional(),
    address: address.optional(),
    hostCaKey: ed25519,
  })
  .refine((review) => review.hostCaKey !== review.publicKey);
export const sshApproval = z.union([sshReview, certificateReview]);
export type SshApproval = z.infer<typeof sshApproval>;
export type SshTarget =
  | SshReview
  | (z.infer<typeof certificateReview> & {
      address: string;
      instanceId: number;
    });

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

export async function matchesEnrollmentKey(review: SshApproval) {
  if (!(await sshIdentityIsPrivate(review.identityFile))) return false;
  try {
    const { stdout } = await promisify(execFile)(
      "ssh-keygen",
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

const enroll = "self-hosted-ci-enroll";
const check = "self-hosted-ci-enroll-check";

function sshHostOptions(review: SshTarget, hostsFile: string) {
  if (!("hostCaKey" in review))
    return [
      "-o",
      "UserKnownHostsFile=" + hostsFile,
      "-o",
      "HostKeyAlgorithms=ssh-ed25519",
    ];

  const principal = `ci-linode-${review.workerId.toLowerCase()}-${review.instanceId}`;
  const policyPath = fileURLToPath(
    new URL("./ssh-host-policy.js", import.meta.url),
  );
  for (const path of [process.execPath, policyPath]) {
    if (!/^\/[a-zA-Z0-9_./-]+$/.test(path))
      throw new Error("Unsupported path for the host certificate verifier");
  }
  const ca = ed25519.parse(review.hostCaKey);
  return [
    "-o",
    "UserKnownHostsFile=/dev/null",
    "-o",
    "HostKeyAlgorithms=" + hostCertificateAlgorithm,
    "-o",
    "CASignatureAlgorithms=ssh-ed25519",
    "-o",
    "HostKeyAlias=" + principal,
    "-o",
    "CheckHostIP=no",
    "-o",
    `KnownHostsCommand=${process.execPath} ${policyPath} ${principal} ${ca} %I %t %K`,
  ];
}

export function enrollmentSshArgs(
  review: SshTarget,
  hostsFile: string,
  command: typeof enroll | typeof check = enroll,
) {
  return [
    "-F",
    "/dev/null",
    "-4",
    "-T",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "GlobalKnownHostsFile=/dev/null",
    ...sshHostOptions(review, hostsFile),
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
    command,
  ];
}

async function runEnrollmentSsh(
  review: SshTarget,
  command: typeof enroll | typeof check,
  input: string | undefined,
  timeout: number,
  signal?: AbortSignal,
) {
  if (signal?.aborted || !(await matchesEnrollmentKey(review))) return false;
  const directory =
    "hostCaKey" in review
      ? undefined
      : await mkdtemp(join(tmpdir(), "ci-enroll-ssh-"));
  try {
    let hostsFile = "/dev/null";
    if (directory && "hostKey" in review) {
      hostsFile = join(directory, "known_hosts");
      await writeFile(hostsFile, `${review.address} ${review.hostKey}\n`, {
        mode: 0o600,
        flag: "wx",
      });
    }
    return await new Promise<boolean>((resolve) => {
      const child = spawn(
        "ssh",
        enrollmentSshArgs(review, hostsFile, command),
        {
          stdio: ["pipe", "ignore", "ignore"],
          env: { PATH: process.env.PATH, LANG: "C" },
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(timeout)])
            : AbortSignal.timeout(timeout),
        },
      );
      child.once("error", () => resolve(false));
      child.once("close", (code) => resolve(code === 0));
      // No remote output is retained, and the token travels only over stdin.
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  } finally {
    if (directory) await rm(directory, { recursive: true, force: true });
  }
}

export function probeSshEnrollment(review: SshTarget, signal?: AbortSignal) {
  return runEnrollmentSsh(review, check, undefined, 8000, signal);
}

export function submitSshEnrollment(
  review: SshTarget,
  secret: string,
  signal?: AbortSignal,
) {
  return runEnrollmentSsh(review, enroll, secret + "\n", 900_000, signal);
}
