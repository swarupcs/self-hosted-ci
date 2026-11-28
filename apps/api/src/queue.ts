import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { commandPayload } from "@self-hosted-ci/shared";
import type { cipher } from "./crypto.js";
export async function enqueue(
  c: PoolClient,
  crypt: ReturnType<typeof cipher>,
  serverId: string,
  generation: number,
  payload: unknown,
  runner?: string,
) {
  const parsed = commandPayload.parse(payload),
    id = randomUUID();
  await c.query(
    `INSERT INTO agent_commands(id,server_id,generation,runner_name,type,payload,expires_at) VALUES($1,$2,$3,$4,$5,$6,now()+interval '5 minutes')`,
    [id, serverId, generation, runner ?? null, parsed.type, crypt.seal(parsed)],
  );
  return id;
}
export async function audit(
  c: PoolClient,
  actor: string,
  action: string,
  target?: string,
  detail: unknown = {},
) {
  await c.query(
    "INSERT INTO audit_logs(actor,action,target,detail) VALUES($1,$2,$3,$4)",
    [actor, action, target, JSON.stringify(detail)],
  );
  await c.query("INSERT INTO operational_events(type,detail) VALUES($1,$2)", [
    action,
    JSON.stringify({
      target,
      ...(typeof detail === "object" && detail ? detail : { detail }),
    }),
  ]);
  await c.query(
    "INSERT INTO notifications(event,target,detail) SELECT $1,$2,$3 FROM notification_preferences WHERE id=1 AND enabled AND events ? $1",
    [action, target, JSON.stringify(detail)],
  );
}
