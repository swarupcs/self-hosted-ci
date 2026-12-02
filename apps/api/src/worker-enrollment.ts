import { z } from "zod";

export const managedEnrollmentKey = "ci-managed-enrollment:";

const request = z.strictObject({
  commit: z.string().regex(/^[0-9a-f]{40}$/),
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  owner: z.string().regex(/^[0-9A-Za-z-]{1,39}$/),
  installationId: z.number().int().positive(),
  origin: z.string().regex(/^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/),
  mode: z.enum(["shared", "dedicated"]),
});

export function workerEnrollmentCommand(values: unknown) {
  const verified = request.safeParse(values);
  if (!verified.success) return undefined;
  const { commit, checksum, owner, installationId, origin, mode } =
    verified.data;
  return [
    "(",
    "  set -eu",
    "  umask 077",
    "  work=$(mktemp -d)",
    "  trap 'rm -rf -- \"$work\"' EXIT",
    `  curl --proto '=https' --tlsv1.2 --fail --silent --show-error --max-time 120 --max-filesize 52428800 -o "$work/source.tar.gz" 'https://codeload.github.com/swarupcs/self-hosted-ci/tar.gz/${commit}'`,
    `  printf '%s  %s\\n' '${checksum}' "$work/source.tar.gz" | sha256sum --check`,
    '  mkdir "$work/source"',
    '  tar -xzf "$work/source.tar.gz" -C "$work/source" --strip-components=1 --no-same-owner --no-same-permissions',
    `  sudo bash "$work/source/scripts/enroll-worker.sh" '${origin}' '${owner}' '${installationId}' '${mode}'`,
    ")",
  ].join("\n");
}
