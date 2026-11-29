import { z } from "zod";

export const queuePriority = z.enum(["low", "normal", "high", "critical"]);

// These expressions use the same aliases in the scheduler and operator views.
export const priorityLabel = `coalesce(
  j.metadata->>'priority_override',
  r.policy->'jobPriorities'->>(j.metadata->>'name'),
  r.policy->'workflowPriorities'->>(wr.workflow_id::text),
  r.policy->'branchPriorities'->>wr.branch,
  r.policy->>'priority', 'normal')`;

export const queueAge = `greatest(0, extract(epoch FROM (now()-coalesce(
  (j.metadata->>'queued_at')::timestamptz,(j.metadata->>'discovered_at')::timestamptz,
  (wr.metadata->>'created_at')::timestamptz,j.updated_at))))`;

export const priorityScore = `(CASE ${priorityLabel}
  WHEN 'low' THEN 0 WHEN 'high' THEN 2 WHEN 'critical' THEN 3 ELSE 1 END)
  + floor(${queueAge}/600)`;
