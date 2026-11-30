import { randomUUID } from "node:crypto";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { database, schema, transaction } from "@self-hosted-ci/database";
import { audit } from "./queue.js";
import { passwordHash } from "./crypto.js";
// Read the password from stdin, never argv or logged environment values.
const args = process.argv.slice(2);
const add = args[0] === "--add";
const email = args[add ? 1 : 0];
let password = "";
for await (const chunk of process.stdin) password += String(chunk);
password = password.trimEnd();
if (
  args.length !== (add ? 2 : 1) ||
  !z.email().max(254).safeParse(email).success ||
  password.length < 11 ||
  password.length > 256
)
  throw new Error(
    "Usage: pipe an 11–256 character password to setup-admin [--add] EMAIL",
  );
const db = database();
try {
  const encoded = await passwordHash(password);
  await transaction(db, async (c, tx) => {
    // Serialize bootstrap and explicit additional-administrator provisioning.
    await c.query("SELECT pg_advisory_xact_lock(192734,3)");
    const [existing] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.users);
    if (add && !existing?.n)
      throw new Error(
        "Initialize the first administrator before adding another",
      );
    if (existing?.n && !add) return;
    const id = randomUUID();
    const [inserted] = await tx
      .insert(schema.users)
      .values({
        id,
        email: email!.toLowerCase(),
        passwordHash: encoded,
      })
      .onConflictDoNothing({ target: schema.users.email })
      .returning({ id: schema.users.id });
    if (!inserted)
      throw new Error("An administrator with that email already exists");
    if (add) await audit(c, "database-operator", "auth.admin.provisioned", id);
  });
  console.log(
    add
      ? "Additional administrator created"
      : "Administrator initialization finished; existing accounts were preserved",
  );
} finally {
  await db.pool.end();
}
