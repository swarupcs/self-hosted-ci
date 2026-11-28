import { eq } from "drizzle-orm";
import { database, schema, transaction } from "@self-hosted-ci/database";
import { clearSecondFactor } from "./mfa.js";
import { audit } from "./queue.js";

// For a lost authenticator: needs shell access to the server and its database credentials.
const email = process.argv[2]?.toLowerCase();
if (!email?.includes("@")) {
  console.error("Usage: reset-admin-two-step EMAIL");
  process.exit(1);
}
const db = database();
try {
  const found = await transaction(db, async (c, tx) => {
    const [user] = await tx
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, email));
    if (!user) return false;
    await clearSecondFactor(tx, user.id);
    // Sessions are ended so nothing signed in earlier keeps access.
    await tx.delete(schema.sessions).where(eq(schema.sessions.userId, user.id));
    await audit(c, "cli", "auth.two_step.reset", user.id);
    return true;
  });
  if (!found) {
    console.error("No account with that email; nothing was changed");
    process.exitCode = 1;
  } else
    console.log(
      "Two-step sign-in turned off and sessions ended. Sign in with the password and set it up again.",
    );
} finally {
  await db.pool.end();
}
