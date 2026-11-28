import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { database, schema, transaction } from "@self-hosted-ci/database";
import { passwordHash } from "./crypto.js";
// Read the password from stdin, never argv or logged environment values.
const email = process.argv[2];
let password = "";
for await (const chunk of process.stdin) password += String(chunk);
password = password.trimEnd();
if (!email?.includes("@") || password.length < 11 || password.length > 256)
  throw new Error(
    "Usage: pipe an 11–256 character password to setup-admin EMAIL",
  );
const db = database();
try {
  const encoded = await passwordHash(password);
  await transaction(db, async (c, tx) => {
    // Serializes concurrent setup runs; only the very first administrator is created.
    await c.query("SELECT pg_advisory_xact_lock(192734,3)");
    const [existing] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.users);
    if (!existing?.n)
      await tx.insert(schema.users).values({
        id: randomUUID(),
        email: email.toLowerCase(),
        passwordHash: encoded,
      });
  });
  console.log(
    "Administrator initialization finished; existing accounts were preserved",
  );
} finally {
  await db.pool.end();
}
