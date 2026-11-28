import type { schema } from "@self-hosted-ci/database";

/** Authenticated administrator session (set by the admin middleware). */
export type Session = typeof schema.sessions.$inferSelect;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      session: Session;
    }
  }
}
