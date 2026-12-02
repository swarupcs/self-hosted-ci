import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { runnerDnsSchema } from "./runner-isolation.js";
import { z } from "zod";

export const runtimeErrorCode = z.enum([
  "VERIFICATION_RECORD_MISSING",
  "VERIFICATION_RECORD_INVALID",
  "VERIFICATION_SCHEMA_UNSUPPORTED",
  "VERIFICATION_RECORD_EXPIRED",
  "VERIFICATION_IN_PROGRESS",
  "ROOTLESS_DOCKER_UNAVAILABLE",
  "ROOTLESS_DOCKER_UNSUPPORTED",
  "RUNTIME_BROKER_UNAVAILABLE",
  "RUNTIME_SOCKET_PERMISSION_DENIED",
  "RUNTIME_PROTOCOL_ERROR",
  "RUNTIME_OPERATION_REJECTED",
]);
export class RuntimeError extends Error {
  constructor(readonly code: z.infer<typeof runtimeErrorCode>) {
    super(
      code === "RUNTIME_OPERATION_REJECTED"
        ? "Runtime operation rejected"
        : code,
    );
  }
}

const attestationSchema = z.strictObject({
  version: z.literal(3),
  bootId: z.uuid(),
  dockerHost: z.string(),
  socketIdentity: z.string().regex(/^\d{1,20}:\d{1,20}:\d{1,21}$/),
  enforcement: z.literal(true),
  network: z.literal(true),
  verifiedAt: z.number().int().positive(),
  checkedAt: z.number().int().positive(),
  networkFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  networkInputs: z.record(
    z.enum(["firewall", "routes", "addresses", "dns"]),
    z.string().regex(/^[0-9a-f]{64}$/),
  ),
  runnerDns: runnerDnsSchema,
});

export function dockerSocketIdentity(host: string) {
  if (host.startsWith("unix:///")) {
    try {
      const socket = lstatSync(host.slice("unix://".length), { bigint: true });
      if (socket.isSocket())
        return `${socket.dev}:${socket.ino}:${socket.ctimeNs}`;
    } catch {
      // Treat a missing or unreadable socket as unavailable.
    }
  }
  throw new RuntimeError("ROOTLESS_DOCKER_UNAVAILABLE");
}

export function parseAttestation(
  value: unknown,
  boot: string,
  host: string,
  now: number,
  identifySocket = dockerSocketIdentity,
) {
  if (typeof value !== "object" || value === null)
    throw new RuntimeError("VERIFICATION_RECORD_INVALID");
  if (!("version" in value) || value.version !== 3)
    throw new RuntimeError("VERIFICATION_SCHEMA_UNSUPPORTED");
  const result = attestationSchema.safeParse(value);
  if (!result.success) throw new RuntimeError("VERIFICATION_RECORD_INVALID");
  const { bootId, dockerHost, verifiedAt, checkedAt } = result.data;
  if (
    bootId !== boot ||
    dockerHost !== host ||
    verifiedAt > checkedAt ||
    checkedAt > now
  )
    throw new RuntimeError("VERIFICATION_RECORD_INVALID");
  if (now - checkedAt >= 120)
    throw new RuntimeError("VERIFICATION_RECORD_EXPIRED");
  if (result.data.socketIdentity !== identifySocket(host))
    throw new RuntimeError("VERIFICATION_RECORD_INVALID");
  return result.data;
}

export function runtimeAttestation(host: string) {
  const path = "/etc/self-hosted-ci/runtime-verified.json";
  let value: unknown;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.uid !== 0 || (st.mode & 0o022) !== 0)
      throw new RuntimeError("VERIFICATION_RECORD_INVALID");
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new RuntimeError(
      (error as NodeJS.ErrnoException).code === "ENOENT"
        ? "VERIFICATION_RECORD_MISSING"
        : "VERIFICATION_RECORD_INVALID",
    );
  }
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return parseAttestation(value, boot, host, Math.floor(Date.now() / 1000));
}

/** Keep root verification from changing the attestation during create or start. */
export async function withRuntimeAdmission<T>(run: () => Promise<T>) {
  const lock = spawn(
    "flock",
    [
      "--shared",
      "--nonblock",
      "/etc/self-hosted-ci/runtime-verification.lock",
      "/bin/sh",
      "-c",
      "printf locked; exec cat >/dev/null",
    ],
    { stdio: ["pipe", "pipe", "ignore"] },
  );
  lock.stdin.on("error", () => {});
  const closed = new Promise<void>((resolve) =>
    lock.once("close", () => resolve()),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const denied = () => reject(new RuntimeError("VERIFICATION_IN_PROGRESS"));
      lock.once("error", denied);
      lock.once("close", denied);
      lock.stdout.once("data", () => resolve());
    });
    return await run();
  } finally {
    lock.stdin.end();
    await closed;
  }
}
