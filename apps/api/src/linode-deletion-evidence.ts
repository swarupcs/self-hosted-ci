import { z } from "zod";

const providerId = z.number().int().positive();
const eventPage = z.object({
  page: z.number().int().positive(),
  pages: z.number().int().nonnegative(),
  data: z.array(z.unknown()).max(100),
});
const completedDelete = z.object({
  id: providerId,
  action: z.literal("linode_delete"),
  status: z.literal("finished"),
  created: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z?$/),
  entity: z.object({
    id: providerId,
    type: z.literal("linode"),
    label: z.string(),
  }),
});

/** Use positive deletion evidence from an already authenticated Linode account. */
export async function completedLinodeDeletion(
  read: (path: string) => Promise<unknown>,
  expected: { instanceId: number; label: string; deletionIntentAt: string },
  now = Date.now(),
) {
  // Linode timestamps can omit the UTC suffix and fractional seconds.
  const since = Math.floor(Date.parse(expected.deletionIntentAt) / 1000) * 1000;
  for (let number = 1; number <= 3; number++) {
    const page = eventPage.safeParse(
      await read("/account/events?page_size=100&page=" + number),
    ).data;
    if (!page || page.page !== number) return;
    for (const entry of page.data) {
      const event = completedDelete.safeParse(entry).data;
      if (
        !event ||
        event.entity.id !== expected.instanceId ||
        event.entity.label !== expected.label
      )
        continue;
      const created = Date.parse(
        event.created.endsWith("Z") ? event.created : event.created + "Z",
      );
      if (created >= since && created <= now + 30_000) return event.id;
    }
    if (number >= page.pages) return;
  }
}
