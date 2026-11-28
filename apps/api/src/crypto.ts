import {
  randomBytes,
  createHash,
  scrypt,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
export const token = () => randomBytes(32).toString("base64url");
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export async function passwordHash(
  password: string,
  salt = randomBytes(16).toString("hex"),
): Promise<string> {
  const derived = await new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, maxmem: 64 * 1024 * 1024 },
      (e, v) => (e ? reject(e) : resolve(v)),
    ),
  );
  return `${salt}:${derived.toString("hex")}`;
}
export async function verifyPassword(password: string, stored: string) {
  const candidate = await passwordHash(password, stored.split(":")[0]);
  const a = Buffer.from(candidate),
    b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}
export function cipher(key: string) {
  const k = Buffer.from(key, "hex");
  if (k.length !== 32 || !/^[a-f0-9]{64}$/i.test(key))
    throw new Error(
      "COMMAND_ENCRYPTION_KEY must contain 32 random bytes in hex",
    );
  return {
    seal(value: unknown) {
      const iv = randomBytes(12),
        c = createCipheriv("aes-256-gcm", k, iv);
      const ciphertext = Buffer.concat([
        c.update(JSON.stringify(value)),
        c.final(),
      ]);
      return Buffer.concat([iv, c.getAuthTag(), ciphertext]).toString("base64");
    },
    open(value: string) {
      const b = Buffer.from(value, "base64"),
        d = createDecipheriv("aes-256-gcm", k, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return JSON.parse(
        Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(),
      ) as unknown;
    },
  };
}
