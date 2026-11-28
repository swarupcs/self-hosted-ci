import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hash } from "./crypto.js";

/** Time-based one-time passwords (RFC 6238): HMAC-SHA1, 30-second steps, 6 digits. */
const period = 30,
  digits = 6;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(bytes: Buffer) {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(text: string) {
  const clean = text.toUpperCase().replace(/[\s=-]/g, "");
  let bits = 0,
    value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = alphabet.indexOf(char);
    if (index < 0) throw new Error("Invalid base32 secret");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
/** A new 160-bit secret, base32 encoded as authenticator apps expect. */
export const newSecret = () => base32Encode(randomBytes(20));
export const timeStep = (now = Date.now()) => Math.floor(now / 1000 / period);

export function code(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = mac[mac.length - 1]! & 15;
  const number = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(number).padStart(digits, "0");
}
/**
 * Returns the matching time step, allowing one step of clock drift either way, or null. A step
 * at or below `lastStep` is rejected so a code cannot be replayed.
 */
export function verify(
  secret: string,
  input: string,
  lastStep: number | null,
  now = Date.now(),
) {
  const candidate = input.replace(/\s/g, "");
  if (!/^\d{6}$/.test(candidate)) return null;
  const current = timeStep(now);
  for (const step of [current - 1, current, current + 1]) {
    if (lastStep !== null && step <= lastStep) continue;
    const expected = Buffer.from(code(secret, step));
    if (timingSafeEqual(expected, Buffer.from(candidate))) return step;
  }
  return null;
}
export function otpauthUri(secret: string, account: string) {
  const issuer = "Self-Hosted CI";
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: "SHA1",
    digits: String(digits),
    period: String(period),
  });
  return `otpauth://totp/${label}?${params}`;
}

/** Recovery codes: 10 codes of 60 random bits, shown once and stored only as hashes. */
export function newRecoveryCodes(count = 10) {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(8)).slice(0, 12).toLowerCase();
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
  });
}
export const recoveryHash = (input: string) =>
  hash("recovery:" + input.toLowerCase().replace(/[^a-z2-7]/g, ""));
export const looksLikeRecoveryCode = (input: string) =>
  input.toLowerCase().replace(/[^a-z2-7]/g, "").length === 12;
