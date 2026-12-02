import { expect, it } from "vitest";
import {
  hasExactHostPrincipal,
  hostCertificateAlgorithm,
} from "../../apps/api/src/ssh-host-certificate.js";

function uint32(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function wireString(value: string | Buffer) {
  const bytes = Buffer.from(value);
  return Buffer.concat([uint32(bytes.length), bytes]);
}

function certificate(principals: string[], type = 2) {
  return Buffer.concat([
    wireString(hostCertificateAlgorithm),
    wireString(Buffer.alloc(32)),
    wireString(Buffer.alloc(32)),
    Buffer.alloc(8),
    uint32(type),
    wireString("reviewed worker"),
    wireString(Buffer.concat(principals.map(wireString))),
  ]).toString("base64");
}

it("requires one exact literal principal for an Ed25519 host certificate", () => {
  const expected = "ci-linode-175fcb70-3f93-44a1-b83b-8a02a5dfbbcd-123";
  expect(hasExactHostPrincipal(certificate([expected]), expected)).toBe(true);
  for (const principals of [
    [],
    ["ci-linode-*"],
    [expected + "4"],
    [expected.toUpperCase()],
    [expected, "unrelated"],
    [expected, expected],
  ]) {
    expect(hasExactHostPrincipal(certificate(principals), expected)).toBe(
      false,
    );
  }
  expect(hasExactHostPrincipal(certificate([expected], 1), expected)).toBe(
    false,
  );
  expect(
    hasExactHostPrincipal(certificate([expected]).slice(0, -8), expected),
  ).toBe(false);
  expect(hasExactHostPrincipal("A".repeat(8193), expected)).toBe(false);
});
