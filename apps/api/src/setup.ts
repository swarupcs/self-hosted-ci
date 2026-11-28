import { randomUUID } from "node:crypto";
import { database, transaction } from "@self-hosted-ci/database";
import { passwordHash } from "./crypto.js";
// Read the password from stdin, never argv or logged environment values.
const email = process.argv[2];
let password = "";
for await (const chunk of process.stdin) password += String(chunk);
password = password.trimEnd();
if (!email?.includes("@") || password.length < 16 || password.length > 256)
  throw new Error(
    "Usage: pipe a 16–256 character password to setup-admin EMAIL",
  );
const db = database();
try {
  const encoded = await passwordHash(password);
  await transaction(db, async (c) => {
    await c.query("SELECT pg_advisory_xact_lock(192734,3)");
    await c.query(
      "INSERT INTO users(id,email,password_hash) SELECT $1,$2,$3 WHERE NOT EXISTS(SELECT 1 FROM users)",
      [randomUUID(), email.toLowerCase(), encoded],
    );
  });
  console.log(
    "Administrator initialization finished; existing accounts were preserved",
  );
} finally {
  await db.pool.end();
}
