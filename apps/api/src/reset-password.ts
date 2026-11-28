import { eq } from "drizzle-orm";
import { database, schema, transaction } from "@self-hosted-ci/database";
import { passwordHash } from "./crypto.js";
import { audit } from "./queue.js";
// Read the password from stdin, never argv or logged environment values.
const email = process.argv[2]?.toLowerCase();
let password = "";
for await (const chunk of process.stdin) password += String(chunk);
password = password.trimEnd();
if (!email?.includes("@") || password.length < 11 || password.length > 256)
  throw new Error(
    "Usage: pipe an 11–256 character password to reset-admin-password EMAIL",
  );
const db = database();
try {
  const encoded = await passwordHash(password);
  const found = await transaction(db, async (c, tx) => {
    const [user] = await tx
      .update(schema.users)
      .set({ passwordHash: encoded })
      .where(eq(schema.users.email, email))
      .returning({ id: schema.users.id });
    if (!user) return false;
    // Sign out every existing session so the old password stops granting access.
    await tx.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
    await audit(c, "cli", "auth.password.reset", user.id);
    return true;
  });
  if (!found) {
    console.error("No account with that email; nothing was changed");
    process.exitCode = 1;
  } else
    console.log("Password reset; existing sessions for the account were ended");
} finally {
  await db.pool.end();
}
