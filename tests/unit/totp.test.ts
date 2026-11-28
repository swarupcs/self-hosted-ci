import { describe, it, expect } from "vitest";
import {
  base32Decode,
  base32Encode,
  code,
  looksLikeRecoveryCode,
  newRecoveryCodes,
  newSecret,
  otpauthUri,
  recoveryHash,
  timeStep,
  verify,
} from "../../apps/api/src/totp.js";

// RFC 6238 appendix B, SHA-1, 6 digits. The ASCII seed is "12345678901234567890".
const rfcSecret = base32Encode(Buffer.from("12345678901234567890"));
const vectors: [number, string][] = [
  [59, "287082"],
  [1111111109, "081804"],
  [1111111111, "050471"],
  [1234567890, "005924"],
  [2000000000, "279037"],
  [20000000000, "353130"],
];

describe("time-based one-time passwords", () => {
  it("matches the RFC 6238 test vectors", () => {
    expect(rfcSecret).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    for (const [seconds, expected] of vectors)
      expect(code(rfcSecret, Math.floor(seconds / 30))).toBe(expected);
  });

  it("round-trips base32 and ignores spaces, case and padding", () => {
    const secret = newSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(secret)).toHaveLength(20);
    expect(base32Encode(base32Decode(secret))).toBe(secret);
    expect(base32Decode("gezd gnbv-gy3t qojq====")).toEqual(
      base32Decode("GEZDGNBVGY3TQOJQ"),
    );
    expect(() => base32Decode("not base32!")).toThrow();
  });

  it("accepts one step of drift and rejects replays and malformed input", () => {
    const now = 1_700_000_000_000,
      step = timeStep(now);
    const at = (s: number) => code(rfcSecret, s);
    expect(verify(rfcSecret, at(step), null, now)).toBe(step);
    expect(verify(rfcSecret, at(step - 1), null, now)).toBe(step - 1);
    expect(verify(rfcSecret, at(step + 1), null, now)).toBe(step + 1);
    expect(verify(rfcSecret, at(step - 2), null, now)).toBeNull();
    expect(verify(rfcSecret, at(step + 2), null, now)).toBeNull();
    // A step already used, or older, is never accepted again.
    expect(verify(rfcSecret, at(step), step, now)).toBeNull();
    expect(verify(rfcSecret, at(step - 1), step, now)).toBeNull();
    expect(verify(rfcSecret, at(step + 1), step, now)).toBe(step + 1);
    expect(
      verify(
        rfcSecret,
        " " + at(step).slice(0, 3) + " " + at(step).slice(3),
        null,
        now,
      ),
    ).toBe(step);
    for (const bad of ["", "12345", "1234567", "abcdef"])
      expect(verify(rfcSecret, bad, null, now)).toBeNull();
  });

  it("builds an otpauth URI that authenticator apps accept", () => {
    const uri = new URL(otpauthUri("GEZDGNBV", "admin@example.com"));
    expect(uri.protocol).toBe("otpauth:");
    expect(uri.host).toBe("totp");
    expect(decodeURIComponent(uri.pathname)).toBe(
      "/Self-Hosted CI:admin@example.com",
    );
    expect(Object.fromEntries(uri.searchParams)).toEqual({
      secret: "GEZDGNBV",
      issuer: "Self-Hosted CI",
      algorithm: "SHA1",
      digits: "6",
      period: "30",
    });
  });

  it("creates distinct recovery codes and hashes them independent of formatting", () => {
    const codes = newRecoveryCodes();
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const c of codes) {
      expect(c).toMatch(/^[a-z2-7]{4}-[a-z2-7]{4}-[a-z2-7]{4}$/);
      expect(looksLikeRecoveryCode(c)).toBe(true);
      expect(recoveryHash(c.toUpperCase().replaceAll("-", " "))).toBe(
        recoveryHash(c),
      );
    }
    expect(looksLikeRecoveryCode("123456")).toBe(false);
    expect(recoveryHash(codes[0]!)).not.toContain(codes[0]!.slice(0, 4));
  });
});
