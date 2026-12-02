import { markdownText } from "./report-markdown.js";

type Run = { id: string; finished: string };
type Delivery = {
  event: "ci.failure.opened" | "ci.failure.recovered";
  run: Run;
  failures: number;
  lastFailedAt: string | null;
  deliveredAt: string | null;
};
export type AlertEvidence = {
  id: string;
  repository: string;
  workflow: string;
  branch: string;
  count: number;
  open: boolean;
  first: Run;
  last: Run;
  recovery?: Run | null;
  note: string | null;
  audit: { at: string; action: string }[];
  deliveries: Delivery[];
};
type Event = { at: string | null; title: string; runId?: string };

function iso(value: string | null | undefined) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function ownerAlertActivity(row: AlertEvidence, team: string) {
  const activity: Event[] = [
    {
      at: iso(row.first.finished),
      title: "First failure recorded",
      runId: row.first.id,
    },
  ];
  if (!row.open) {
    const recovery =
      row.recovery ??
      row.deliveries.find((d) => d.event === "ci.failure.recovered")?.run;
    activity.push({
      at: iso(recovery?.finished),
      title: "Incident recovered",
      runId: recovery?.id,
    });
  }
  for (const entry of row.audit.slice(0, 100).reverse()) {
    activity.push({
      at: iso(entry.at),
      title:
        entry.action === "owner_alert.acknowledged"
          ? "Alert acknowledged"
          : "Acknowledgement removed",
    });
  }
  for (const delivery of row.deliveries) {
    const prefix =
      delivery.event === "ci.failure.opened"
        ? "Failure notification"
        : "Recovery notification";
    if (delivery.failures > 0)
      activity.push({
        at: iso(delivery.lastFailedAt),
        title: `${prefix} had ${delivery.failures} failed ${delivery.failures === 1 ? "attempt" : "attempts"}`,
      });
    const delivered = iso(delivery.deliveredAt);
    if (delivered)
      activity.push({ at: delivered, title: prefix + " delivered" });
  }
  activity.sort((a, b) => {
    if (a.at === b.at) return 0;
    if (!a.at) return 1;
    if (!b.at) return -1;
    return a.at.localeCompare(b.at);
  });
  return {
    id: row.id,
    repository: row.repository,
    workflow: row.workflow,
    branch: row.branch,
    count: row.count,
    open: row.open,
    latestRun: row.last.id,
    note: row.note,
    team,
    activity,
    capped: row.audit.length > 100,
  };
}

export function ownerAlertHandoff(
  record: ReturnType<typeof ownerAlertActivity>,
) {
  const lines = [
    "# CI incident handoff",
    "",
    `- Repository · ${markdownText(record.repository)}`,
    `- Workflow · ${markdownText(record.workflow)}`,
    `- Branch · ${markdownText(record.branch)}`,
    `- Team · ${markdownText(record.team)}`,
    `- Status · ${record.open ? "Active" : "Recovered"}`,
    `- Failed attempts · ${record.count}`,
    `- Latest run · #${record.latestRun}`,
  ];
  if (record.note)
    lines.push("", "## Handoff note", "", markdownText(record.note));
  lines.push("", "## Activity", "");
  if (record.capped)
    lines.push("Showing the latest 100 retained acknowledgement changes.", "");
  lines.push(
    ...record.activity.map(
      (event) =>
        `- ${event.at ?? "Time unavailable"} · ${event.title}${event.runId ? " · Run #" + event.runId : ""}`,
    ),
    "",
  );
  return lines.join("\n");
}
