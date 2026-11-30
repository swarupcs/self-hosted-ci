const controls = [
  [
    "Maximum concurrent runners",
    "/scheduling?tab=capacity&setting=scheduler-settings",
    "Scheduling · Capacity",
    "concurrency slots capacity limit",
  ],
  [
    "Placement and failover",
    "/scheduling?tab=capacity&setting=scheduler-settings",
    "Scheduling · Capacity",
    "scheduler mode priority fallback",
  ],
  [
    "Maintenance window",
    "/scheduling?tab=worker-upgrades&setting=worker-rollout",
    "Scheduling · Worker upgrades",
    "release rollout window upgrade",
  ],
  [
    "Notification preferences",
    "/settings?tab=notifications&setting=notification-preferences",
    "Settings · Notifications",
    "alerts events subscriptions",
  ],
  [
    "Repository access policy",
    "/settings?tab=repositories&setting=repository-access-policy",
    "Settings · Repositories",
    "visibility private public eligibility trust",
  ],
  [
    "Data retention",
    "/settings?tab=data-system&setting=data-retention",
    "Settings · Data & system",
    "audit events logs metrics expiration",
  ],
  [
    "Latency targets",
    "/planning?tab=latency-targets",
    "Planning · Latency targets",
    "p95 queue wait provisioning alerts",
  ],
  [
    "Scheduler policy reviews",
    "/planning?tab=policy-reviews",
    "Planning · Policy reviews",
    "approvals rollback",
  ],
] as const;

export function findSettings(query: string) {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return words.length
    ? controls.filter(([label, , , keywords]) =>
        words.every((word) =>
          `${label} ${keywords}`.toLowerCase().includes(word),
        ),
      )
    : [];
}
